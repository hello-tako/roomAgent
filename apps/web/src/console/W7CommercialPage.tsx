import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  Gift,
  Globe,
  KeyRound,
  RefreshCw,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useState, type ComponentType, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { errorText } from "../api/kumiro";
import {
  acceptOwnershipTransfer,
  addOrgGroupMember,
  assignRbacRole,
  attributeReferralCode,
  cancelBillingV2,
  cancelOwnershipTransfer,
  changeBillingV2Plan,
  createAuditExport,
  createOrgGroup,
  createReferralCode,
  DATA_RESIDENCY_REGIONS,
  deleteAuditExport,
  getBillingV2Summary,
  getDataResidency,
  getSsoConfig,
  getTeamV2Snapshot,
  getUsageMeters,
  initiateOwnershipTransfer,
  isW7FeatureDisabledError,
  issueScimToken,
  listAuditExports,
  listReferrals,
  listScimTokens,
  RBAC_ROLES,
  refundBillingV2,
  removeGroupMember,
  revokeScimToken,
  runAuditExport,
  saveSsoConfig,
  startBillingV2Trial,
  submitEnterpriseContactSales,
  updateAuditExport,
  USAGE_METRIC_KEYS,
  updateDataResidency,
  type AuditExportCadence,
  type AuditExportFormat,
  type BillingV2Interval,
  type BillingV2PlanCode,
  type BillingV2Status,
  type BillingV2Summary,
  type DataResidencyRecord,
  type DataResidencyRegion,
  type OrgGroupRecord,
  type OwnershipTransferRecord,
  type RbacRole,
  type ReferralAttributionRecord,
  type ReferralCodeRecord,
  type RoleBindingRecord,
  type ScheduledAuditExportRecord,
  type ScimTokenRecord,
  type SsoConfigRecord,
  type SsoProtocol,
  type UsageMeterSnapshot,
  type UsageMetricKey,
} from "../api/w7";
import {
  isW7BillingV2Enabled,
  isW7EnterpriseEnabled,
  isW7ReferralsEnabled,
  isW7TeamRbacV2Enabled,
  PRICING_NUMBERS,
} from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { ConfirmDialog, type ConfirmDialogTone } from "../../../../packages/ui/src/ConfirmDialog";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

type CommercialTab = "billing" | "rbac" | "enterprise" | "referrals";

const METER_LABELS: Record<UsageMetricKey, string> = {
  agent_messages: "Agent messages",
  tasks_completed: "Tasks completed",
  runner_minutes: "Runner minutes",
  storage_bytes: "Storage",
  packs_installed: "Packs installed",
  integrations_active: "Active integrations",
};

function formatMeterValue(key: UsageMetricKey, val: number): string {
  if (key === "storage_bytes") {
    if (val >= 1024 * 1024 * 1024) return `${(val / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    if (val >= 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(1)} MB`;
    if (val >= 1024) return `${(val / 1024).toFixed(1)} KB`;
    return `${val} B`;
  }
  if (key === "runner_minutes") return `${val.toLocaleString("en-US")} min`;
  return val.toLocaleString("en-US");
}

interface PendingConfirmAction {
  title: string;
  description: string;
  confirmLabel: string;
  tone?: ConfirmDialogTone;
  requireText?: string;
  run: () => Promise<void>;
}

const PLAN_TIER_RANK: Record<string, number> = {
  free: 0,
  pro: 1,
  team: 2,
  business: 3,
  enterprise: 4,
};

export function billingStatusTone(
  status: BillingV2Status | (string & {}),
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

function formatCentsUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)} USD`;
}

function initialTabFromFlags(requested: string | null): CommercialTab {
  if (
    requested === "billing" ||
    requested === "rbac" ||
    requested === "enterprise" ||
    requested === "referrals"
  ) {
    return requested;
  }
  if (isW7BillingV2Enabled()) return "billing";
  if (isW7TeamRbacV2Enabled()) return "rbac";
  if (isW7EnterpriseEnabled()) return "enterprise";
  if (isW7ReferralsEnabled()) return "referrals";
  return "billing";
}

export function W7CommercialPage() {
  const { orgId, rooms } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const billingFlag = isW7BillingV2Enabled();
  const rbacFlag = isW7TeamRbacV2Enabled();
  const enterpriseFlag = isW7EnterpriseEnabled();
  const referralsFlag = isW7ReferralsEnabled();

  const [activeTab, setActiveTab] = useState<CommercialTab>(() =>
    initialTabFromFlags(searchParams.get("tab")),
  );

  // Billing & Usage state
  const [billingLoading, setBillingLoading] = useState(false);
  const [billingDisabled, setBillingDisabled] = useState(false);
  const [meteringDisabled, setMeteringDisabled] = useState(false);
  const [billingV2Disabled, setBillingV2Disabled] = useState(false);
  const [usage, setUsage] = useState<UsageMeterSnapshot | null>(null);
  const [billing, setBilling] = useState<BillingV2Summary | null>(null);
  const [selectedPlan, setSelectedPlan] = useState<BillingV2PlanCode>("pro");
  const [selectedInterval, setSelectedInterval] = useState<BillingV2Interval>("monthly");
  const [seatQuantity, setSeatQuantity] = useState("2");
  const [billingBusy, setBillingBusy] = useState(false);

  // Team & RBAC state
  const [rbacLoading, setRbacLoading] = useState(false);
  const [rbacDisabled, setRbacDisabled] = useState(false);
  const [bindings, setBindings] = useState<RoleBindingRecord[]>([]);
  const [groups, setGroups] = useState<OrgGroupRecord[]>([]);
  const [transfers, setTransfers] = useState<OwnershipTransferRecord[]>([]);
  const [rbacUserId, setRbacUserId] = useState("");
  const [rbacRole, setRbacRole] = useState<RbacRole>("member");
  const [rbacRoomScope, setRbacRoomScope] = useState("");
  const [groupName, setGroupName] = useState("");
  const [groupDesc, setGroupDesc] = useState("");
  const [groupMemberInputs, setGroupMemberInputs] = useState<Record<string, string>>({});
  const [transferToUser, setTransferToUser] = useState("");
  const [issuedTransferToken, setIssuedTransferToken] = useState<string | null>(null);
  const [acceptTokens, setAcceptTokens] = useState<Record<string, string>>({});
  const [rbacBusy, setRbacBusy] = useState(false);

  // Enterprise state
  const [enterpriseLoading, setEnterpriseLoading] = useState(false);
  const [enterpriseDisabled, setEnterpriseDisabled] = useState(false);
  const [enterpriseSuiteDisabled, setEnterpriseSuiteDisabled] = useState(false);
  const [residencyDisabled, setResidencyDisabled] = useState(false);
  const [ssoProtocol, setSsoProtocol] = useState<SsoProtocol>("oidc");
  const [ssoIssuer, setSsoIssuer] = useState("");
  const [ssoDomains, setSsoDomains] = useState("");
  const [ssoEnabled, setSsoEnabled] = useState(false);
  const [scimTokens, setScimTokens] = useState<ScimTokenRecord[]>([]);
  const [scimName, setScimName] = useState("");
  const [issuedScimToken, setIssuedScimToken] = useState<string | null>(null);
  const [auditExports, setAuditExports] = useState<ScheduledAuditExportRecord[]>([]);
  const [auditCadence, setAuditCadence] = useState<AuditExportCadence>("daily");
  const [auditFormat, setAuditFormat] = useState<AuditExportFormat>("jsonl");
  const [auditDest, setAuditDest] = useState("");
  const [residency, setResidency] = useState<DataResidencyRecord | null>(null);
  const [residencyRegion, setResidencyRegion] = useState<DataResidencyRegion>("auto");
  const [salesCompany, setSalesCompany] = useState("");
  const [salesEmail, setSalesEmail] = useState("");
  const [salesSeats, setSalesSeats] = useState("25");
  const [salesRegion, setSalesRegion] = useState<DataResidencyRegion>("auto");
  const [salesNotes, setSalesNotes] = useState("");
  const [salesLeadId, setSalesLeadId] = useState<string | null>(null);
  const [enterpriseBusy, setEnterpriseBusy] = useState(false);

  // Referrals state
  const [referralsLoading, setReferralsLoading] = useState(false);
  const [referralsDisabled, setReferralsDisabled] = useState(false);
  const [referralCodes, setReferralCodes] = useState<ReferralCodeRecord[]>([]);
  const [attributions, setAttributions] = useState<ReferralAttributionRecord[]>([]);
  const [referredBy, setReferredBy] = useState<ReferralAttributionRecord | null>(null);
  const [redeemCode, setRedeemCode] = useState("");
  const [referralKind, setReferralKind] = useState<"referral" | "affiliate">("referral");
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [referralBusy, setReferralBusy] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmAction | null>(null);

  useEffect(() => {
    document.title = `${t.w7.title} · Kumiro Console`;
  }, [t.w7.title]);

  const switchTab = (tab: CommercialTab) => {
    setActiveTab(tab);
    setSearchParams({ tab }, { replace: true });
  };

  const loadBillingTab = useCallback(async () => {
    if (!orgId || !billingFlag) {
      setBillingDisabled(!billingFlag);
      setMeteringDisabled(!billingFlag);
      setBillingV2Disabled(!billingFlag);
      return;
    }
    setBillingLoading(true);
    setBillingDisabled(false);
    setMeteringDisabled(false);
    setBillingV2Disabled(false);
    try {
      const [usageRes, billRes] = await Promise.allSettled([
        getUsageMeters(orgId),
        getBillingV2Summary(orgId),
      ]);
      const usageOff = usageRes.status === "rejected" && isW7FeatureDisabledError(usageRes.reason);
      const billOff = billRes.status === "rejected" && isW7FeatureDisabledError(billRes.reason);
      setMeteringDisabled(usageOff);
      setBillingV2Disabled(billOff);
      if (usageOff && billOff) {
        setBillingDisabled(true);
        setUsage(null);
        setBilling(null);
        return;
      }
      if (usageRes.status === "fulfilled") {
        setUsage(usageRes.value);
      } else if (usageOff) {
        setUsage(null);
      } else {
        pushToast({ tone: "error", title: errorText(usageRes.reason, "Failed to load usage") });
      }
      if (billRes.status === "fulfilled") {
        setBilling(billRes.value);
        setSelectedPlan(billRes.value.subscription.plan_code);
        setSelectedInterval(billRes.value.subscription.billing_interval);
        setSeatQuantity(String(billRes.value.subscription.seat_quantity));
      } else if (billOff) {
        setBilling(null);
      } else {
        pushToast({ tone: "error", title: errorText(billRes.reason, "Failed to load billing") });
      }
    } finally {
      setBillingLoading(false);
    }
  }, [billingFlag, orgId, pushToast]);

  const loadRbacTab = useCallback(
    async (opts?: { background?: boolean }) => {
      if (!orgId || !rbacFlag) {
        setRbacDisabled(!rbacFlag);
        return;
      }
      if (!opts?.background) setRbacLoading(true);
      setRbacDisabled(false);
      try {
        const snap = await getTeamV2Snapshot(orgId);
        setBindings(snap.bindings);
        setGroups(snap.groups);
        setTransfers(snap.transfers);
      } catch (err) {
        if (isW7FeatureDisabledError(err)) {
          setRbacDisabled(true);
        } else {
          pushToast({ tone: "error", title: errorText(err, "Failed to load RBAC data") });
        }
      } finally {
        if (!opts?.background) setRbacLoading(false);
      }
    },
    [orgId, pushToast, rbacFlag],
  );

  const loadEnterpriseTab = useCallback(async () => {
    if (!orgId || !enterpriseFlag) {
      setEnterpriseDisabled(!enterpriseFlag);
      setEnterpriseSuiteDisabled(!enterpriseFlag);
      setResidencyDisabled(!enterpriseFlag);
      return;
    }
    setEnterpriseLoading(true);
    setEnterpriseDisabled(false);
    setEnterpriseSuiteDisabled(false);
    setResidencyDisabled(false);
    try {
      const [ssoRes, scimRes, exportsRes, resRes] = await Promise.allSettled([
        getSsoConfig(orgId),
        listScimTokens(orgId),
        listAuditExports(orgId),
        getDataResidency(orgId),
      ]);
      const suiteOff = [ssoRes, scimRes, exportsRes].every(
        (r) => r.status === "rejected" && isW7FeatureDisabledError(r.reason),
      );
      const resOff = resRes.status === "rejected" && isW7FeatureDisabledError(resRes.reason);
      setEnterpriseSuiteDisabled(suiteOff);
      setResidencyDisabled(resOff);
      if (suiteOff && resOff) {
        setEnterpriseDisabled(true);
        return;
      }
      if (ssoRes.status === "fulfilled" && ssoRes.value) {
        const cfg: SsoConfigRecord = ssoRes.value;
        setSsoProtocol(cfg.protocol);
        setSsoIssuer(cfg.issuer);
        setSsoDomains(cfg.domain_allowlist.join(", "));
        setSsoEnabled(cfg.enabled);
      } else if (ssoRes.status === "rejected" && !isW7FeatureDisabledError(ssoRes.reason)) {
        pushToast({ tone: "error", title: errorText(ssoRes.reason, "Failed to load SSO config") });
      }
      if (scimRes.status === "fulfilled") {
        setScimTokens(scimRes.value);
      } else if (scimRes.status === "rejected" && !isW7FeatureDisabledError(scimRes.reason)) {
        pushToast({
          tone: "error",
          title: errorText(scimRes.reason, "Failed to load SCIM tokens"),
        });
      }
      if (exportsRes.status === "fulfilled") {
        setAuditExports(exportsRes.value);
      } else if (exportsRes.status === "rejected" && !isW7FeatureDisabledError(exportsRes.reason)) {
        pushToast({
          tone: "error",
          title: errorText(exportsRes.reason, "Failed to load audit exports"),
        });
      }
      if (resRes.status === "fulfilled") {
        setResidency(resRes.value);
        setResidencyRegion(resRes.value.region);
      } else if (resOff) {
        setResidency(null);
      } else if (resRes.status === "rejected") {
        pushToast({
          tone: "error",
          title: errorText(resRes.reason, "Failed to load data residency"),
        });
      }
    } finally {
      setEnterpriseLoading(false);
    }
  }, [enterpriseFlag, orgId, pushToast]);

  const loadReferralsTab = useCallback(async () => {
    if (!orgId || !referralsFlag) {
      setReferralsDisabled(!referralsFlag);
      return;
    }
    setReferralsLoading(true);
    setReferralsDisabled(false);
    try {
      const data = await listReferrals(orgId);
      setReferralCodes(data.codes);
      setAttributions(data.attributions);
      setReferredBy(data.referred_by ?? null);
    } catch (err) {
      if (isW7FeatureDisabledError(err)) {
        setReferralsDisabled(true);
      } else {
        pushToast({ tone: "error", title: errorText(err, "Failed to load referrals") });
      }
    } finally {
      setReferralsLoading(false);
    }
  }, [orgId, pushToast, referralsFlag]);

  useEffect(() => {
    if (activeTab === "billing") void loadBillingTab();
    else if (activeTab === "rbac") void loadRbacTab();
    else if (activeTab === "enterprise") void loadEnterpriseTab();
    else if (activeTab === "referrals") void loadReferralsTab();
  }, [activeTab, loadBillingTab, loadEnterpriseTab, loadRbacTab, loadReferralsTab]);

  // Billing handlers
  const parsedSeats = Math.min(1000, Math.max(1, Number.parseInt(seatQuantity, 10) || 1));

  const handleStartTrial = async () => {
    if (!orgId) return;
    setBillingBusy(true);
    try {
      const next = await startBillingV2Trial(orgId, {
        plan_code: selectedPlan === "free" ? "pro" : selectedPlan,
        billing_interval: selectedInterval,
        seat_quantity: parsedSeats,
      });
      setBilling((prev) => ({
        ...next,
        invoices: next.latest_invoice
          ? [next.latest_invoice, ...(prev?.invoices ?? [])]
          : next.invoices.length > 0
            ? next.invoices
            : (prev?.invoices ?? []),
        extended_plans:
          next.extended_plans.length > 0 ? next.extended_plans : (prev?.extended_plans ?? []),
      }));
      pushToast({ tone: "success", title: "14-day trial started" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to start trial") });
    } finally {
      setBillingBusy(false);
    }
  };

  const handleChangePlan = async () => {
    if (!orgId) return;
    setBillingBusy(true);
    try {
      const currentStatus = billing?.subscription.status ?? "free";
      const action: "activate" | "change_plan" =
        currentStatus === "active" || currentStatus === "dunning" || currentStatus === "past_due"
          ? "change_plan"
          : "activate";
      const next = await changeBillingV2Plan(orgId, {
        plan_code: selectedPlan,
        billing_interval: selectedInterval,
        seat_quantity: parsedSeats,
        action,
      });
      setBilling((prev) => ({
        ...next,
        invoices: next.latest_invoice
          ? [next.latest_invoice, ...(prev?.invoices ?? [])]
          : next.invoices.length > 0
            ? next.invoices
            : (prev?.invoices ?? []),
        extended_plans:
          next.extended_plans.length > 0 ? next.extended_plans : (prev?.extended_plans ?? []),
      }));
      pushToast({ tone: "success", title: "Subscription updated" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to update subscription") });
    } finally {
      setBillingBusy(false);
    }
  };

  const requestChangePlanConfirm = (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || billingBusy) return;
    const currentPlan = billing?.subscription.plan_code ?? "free";
    const currentInterval = billing?.subscription.billing_interval ?? "monthly";
    const currentSeats = billing?.subscription.seat_quantity ?? 1;
    const isDowngrade = (PLAN_TIER_RANK[selectedPlan] ?? 2) < (PLAN_TIER_RANK[currentPlan] ?? 0);
    const isSeatDecrease = parsedSeats < currentSeats;
    const isSeatChange = parsedSeats !== currentSeats;
    setPendingConfirm({
      tone: isDowngrade || isSeatDecrease ? "warning" : "default",
      title: isDowngrade
        ? "Downgrade subscription plan?"
        : isSeatChange
          ? "Confirm plan and seat change?"
          : "Confirm subscription update?",
      description: `Change subscription from ${currentPlan} (${currentInterval}, ${currentSeats} seat${currentSeats === 1 ? "" : "s"}) to ${selectedPlan} (${selectedInterval}, ${parsedSeats} seat${parsedSeats === 1 ? "" : "s"}). Billing changes apply via Dodo Payments.`,
      confirmLabel: isDowngrade ? "Confirm downgrade" : "Confirm update",
      run: handleChangePlan,
    });
  };

  const handleCancelBilling = async () => {
    if (!orgId) return;
    setBillingBusy(true);
    try {
      const sub = await cancelBillingV2(orgId, true);
      setBilling((prev) => (prev ? { ...prev, subscription: sub } : prev));
      pushToast({ tone: "info", title: "Cancellation scheduled" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to cancel subscription") });
    } finally {
      setBillingBusy(false);
    }
  };

  const handleRefundBilling = async () => {
    if (!orgId) return;
    setBillingBusy(true);
    try {
      const res = await refundBillingV2(orgId, { reason: "14_day_guarantee" });
      setBilling((prev) =>
        prev
          ? {
              ...prev,
              subscription: res.subscription,
              invoices: res.invoice
                ? prev.invoices.map((inv) => (inv.id === res.invoice!.id ? res.invoice! : inv))
                : prev.invoices,
            }
          : prev,
      );
      pushToast({ tone: "success", title: "100% 14-day refund processed" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Refund request failed") });
    } finally {
      setBillingBusy(false);
    }
  };

  // RBAC handlers
  const handleAssignRole = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !rbacUserId.trim()) return;
    setRbacBusy(true);
    try {
      const scope =
        rbacRole === "guest"
          ? rbacRoomScope
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const created = await assignRbacRole(orgId, {
        user_id: rbacUserId.trim(),
        role: rbacRole,
        room_scope: scope,
      });
      setBindings((prev) => [
        created,
        ...prev.filter((b) => b.user_id !== created.user_id && b.id !== created.id),
      ]);
      setRbacUserId("");
      setRbacRoomScope("");
      pushToast({ tone: "success", title: `Assigned ${created.role} role` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to assign role") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleCreateGroup = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !groupName.trim()) return;
    setRbacBusy(true);
    try {
      const created = await createOrgGroup(orgId, {
        name: groupName.trim(),
        description: groupDesc.trim(),
      });
      setGroups((prev) => [created, ...prev]);
      setGroupName("");
      setGroupDesc("");
      pushToast({ tone: "success", title: "Group created" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to create group") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleAddGroupMember = async (e: FormEvent, groupId: string) => {
    e.preventDefault();
    const userId = (groupMemberInputs[groupId] ?? "").trim();
    if (!orgId || !userId) return;
    setRbacBusy(true);
    try {
      const updated = await addOrgGroupMember(orgId, groupId, userId);
      setGroups((prev) =>
        prev.map((g) => {
          if (g.id !== groupId) return g;
          if (updated) return updated;
          return g.members.includes(userId) ? g : { ...g, members: [...g.members, userId] };
        }),
      );
      setGroupMemberInputs((prev) => ({ ...prev, [groupId]: "" }));
      pushToast({ tone: "success", title: "Member added to group" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to add group member") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleRemoveGroupMember = async (groupId: string, userId: string) => {
    if (!orgId || !userId) return;
    setRbacBusy(true);
    try {
      await removeGroupMember(orgId, groupId, userId);
      setGroups((prev) =>
        prev.map((g) =>
          g.id === groupId ? { ...g, members: g.members.filter((m) => m !== userId) } : g,
        ),
      );
      pushToast({ tone: "success", title: "Member removed from group" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to remove group member") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleInitiateTransfer = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !transferToUser.trim()) return;
    setRbacBusy(true);
    try {
      const res = await initiateOwnershipTransfer(orgId, transferToUser.trim());
      setTransfers((prev) => [res.transfer, ...prev.filter((tr) => tr.id !== res.transfer.id)]);
      setIssuedTransferToken(res.token ?? null);
      setTransferToUser("");
      await loadRbacTab({ background: true });
      pushToast({ tone: "success", title: "Ownership transfer initiated" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to initiate transfer") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    if (!orgId) return;
    setRbacBusy(true);
    try {
      await cancelOwnershipTransfer(orgId, transferId);
      setAcceptTokens((prev) => {
        const next = { ...prev };
        delete next[transferId];
        return next;
      });
      await loadRbacTab({ background: true });
      pushToast({ tone: "info", title: "Ownership transfer cancelled" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to cancel transfer") });
    } finally {
      setRbacBusy(false);
    }
  };

  const handleAcceptTransfer = async (transferId: string) => {
    if (!orgId) return;
    const token = (acceptTokens[transferId] ?? issuedTransferToken ?? "").trim();
    if (!token) {
      pushToast({ tone: "error", title: "Transfer token is required to accept." });
      return;
    }
    setRbacBusy(true);
    try {
      await acceptOwnershipTransfer(orgId, token);
      setTransfers((prev) =>
        prev.map((tr) => (tr.id === transferId ? { ...tr, status: "completed" } : tr)),
      );
      setAcceptTokens((prev) => {
        const next = { ...prev };
        delete next[transferId];
        return next;
      });
      await loadRbacTab({ background: true });
      pushToast({ tone: "success", title: "Ownership transfer accepted" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to accept transfer") });
    } finally {
      setRbacBusy(false);
    }
  };

  // Enterprise handlers
  const handleSaveSso = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !ssoIssuer.trim()) return;
    setEnterpriseBusy(true);
    try {
      const domains = ssoDomains
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean);
      const saved = await saveSsoConfig(orgId, {
        protocol: ssoProtocol,
        issuer: ssoIssuer.trim(),
        domain_allowlist: domains,
        enabled: ssoEnabled,
      });
      setSsoProtocol(saved.protocol);
      setSsoIssuer(saved.issuer);
      setSsoDomains(saved.domain_allowlist.join(", "));
      setSsoEnabled(saved.enabled);
      pushToast({ tone: "success", title: "SSO configuration saved" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to save SSO config") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleIssueScimToken = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !scimName.trim()) return;
    setEnterpriseBusy(true);
    try {
      const res = await issueScimToken(orgId, scimName.trim());
      setScimTokens((prev) => [res.token, ...prev]);
      setIssuedScimToken(res.plain_token);
      setScimName("");
      pushToast({ tone: "success", title: "SCIM token issued" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to issue SCIM token") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleRevokeScimToken = async (tokenId: string) => {
    if (!orgId) return;
    setEnterpriseBusy(true);
    try {
      await revokeScimToken(orgId, tokenId);
      setScimTokens((prev) =>
        prev.map((tok) => (tok.id === tokenId ? { ...tok, status: "revoked" } : tok)),
      );
      pushToast({ tone: "info", title: "SCIM token revoked" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to revoke SCIM token") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleCreateAuditExport = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !auditDest.trim()) return;
    setEnterpriseBusy(true);
    try {
      const created = await createAuditExport(orgId, {
        cadence: auditCadence,
        format: auditFormat,
        destination_ref: auditDest.trim(),
      });
      setAuditExports((prev) => [created, ...prev]);
      setAuditDest("");
      pushToast({ tone: "success", title: "Scheduled audit export created" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to create audit schedule") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleRunAuditExport = async (exportId: string) => {
    if (!orgId) return;
    setEnterpriseBusy(true);
    try {
      const updated = await runAuditExport(orgId, exportId);
      setAuditExports((prev) =>
        prev.map((ex) =>
          ex.id === exportId
            ? {
                ...ex,
                last_row_count: updated.last_row_count,
                last_exported_at: updated.last_exported_at ?? ex.last_exported_at,
              }
            : ex,
        ),
      );
      pushToast({ tone: "success", title: "Audit export executed" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to run audit export") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleToggleAuditExport = async (exp: ScheduledAuditExportRecord) => {
    if (!orgId) return;
    const nextStatus: "active" | "paused" = exp.status === "paused" ? "active" : "paused";
    setEnterpriseBusy(true);
    try {
      const res = await updateAuditExport(orgId, exp.id, { status: nextStatus });
      setAuditExports((prev) =>
        prev.map((item) =>
          item.id === exp.id ? (res.schedule ?? { ...item, status: res.status }) : item,
        ),
      );
      pushToast({
        tone: "info",
        title: nextStatus === "paused" ? "Audit export paused" : "Audit export resumed",
      });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to update audit export") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleDeleteAuditExport = async (exportId: string) => {
    if (!orgId) return;
    setEnterpriseBusy(true);
    try {
      await deleteAuditExport(orgId, exportId);
      setAuditExports((prev) => prev.filter((item) => item.id !== exportId));
      pushToast({ tone: "info", title: "Audit export schedule deleted" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to delete audit export") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleSaveResidency = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId) return;
    setEnterpriseBusy(true);
    try {
      const updated = await updateDataResidency(orgId, residencyRegion);
      setResidency(updated);
      setResidencyRegion(updated.region);
      pushToast({ tone: "success", title: "Data residency updated" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to update data residency") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const handleContactSales = async (e: FormEvent) => {
    e.preventDefault();
    if (!salesCompany.trim() || !salesEmail.trim()) return;
    setEnterpriseBusy(true);
    try {
      const res = await submitEnterpriseContactSales({
        org_id: orgId || undefined,
        company_name: salesCompany.trim(),
        email: salesEmail.trim(),
        requested_seats: Math.max(1, Number.parseInt(salesSeats, 10) || 25),
        region_preference: salesRegion,
        notes: salesNotes.trim(),
      });
      setSalesLeadId(res.lead_id);
      setSalesNotes("");
      pushToast({ tone: "success", title: "Sales inquiry recorded" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to submit inquiry") });
    } finally {
      setEnterpriseBusy(false);
    }
  };

  // Referrals handlers
  const handleCreateReferralCode = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId) return;
    setReferralBusy(true);
    try {
      const created = await createReferralCode(orgId, referralKind);
      setReferralCodes((prev) => [created, ...prev]);
      pushToast({ tone: "success", title: `Created ${created.code}` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to create referral code") });
    } finally {
      setReferralBusy(false);
    }
  };

  const handleRedeemReferralCode = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !redeemCode.trim()) return;
    setReferralBusy(true);
    try {
      const attributed = await attributeReferralCode(orgId, redeemCode.trim());
      setReferredBy(attributed);
      setRedeemCode("");
      pushToast({ tone: "success", title: `Attributed code ${attributed.code}` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Failed to redeem referral code") });
    } finally {
      setReferralBusy(false);
    }
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      // Clipboard may be unavailable in headless tests.
    }
    setCopiedCode(key);
    window.setTimeout(() => setCopiedCode((cur) => (cur === key ? null : cur)), 1600);
  };

  const tabs: Array<{
    id: CommercialTab;
    label: string;
    icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
    enabled: boolean;
  }> = [
    { id: "billing", label: t.w7.billingTab, icon: FinOpsBreakerIcon, enabled: billingFlag },
    { id: "rbac", label: t.w7.rbacTab, icon: ZeroTrustHitlIcon, enabled: rbacFlag },
    { id: "enterprise", label: t.w7.enterpriseTab, icon: MerkleAuditIcon, enabled: enterpriseFlag },
    { id: "referrals", label: t.w7.referralsTab, icon: Gift, enabled: referralsFlag },
  ];

  const cardCls =
    "min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5";
  const railCardCls =
    "min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 xl:sticky xl:top-4";
  const inputCls =
    "min-h-[44px] w-full min-w-0 rounded-[12px] border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)]";
  const labelCls = "mb-1.5 block text-[12px] font-medium text-[var(--k-text-secondary)]";
  const primaryBtnCls =
    "inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[12px] bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-all hover:bg-[var(--k-accent-hover)] disabled:opacity-50";
  const secondaryBtnCls =
    "inline-flex min-h-[44px] items-center justify-center gap-2 rounded-[12px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-bg-elevated)] disabled:opacity-50";

  const confirmBusy = billingBusy || rbacBusy || enterpriseBusy || referralBusy;

  return (
    <div className="mx-auto w-full max-w-[1280px] min-w-0 space-y-6 p-4 sm:p-6">
      {/* V9 Precision Optical Header */}
      <header className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <div
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
              aria-hidden="true"
            >
              <FinOpsBreakerIcon size={20} />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.08em] text-[var(--k-accent)]">
                  Commercial &amp; Billing
                </span>
                {billing?.subscription && (
                  <Badge tone={billingStatusTone(billing.subscription.status)}>
                    {billing.subscription.plan_code} · {billing.subscription.status}
                  </Badge>
                )}
              </div>
              <h1 className="mt-1 break-words font-(family-name:--k-font-display) text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
                {t.w7.title}
              </h1>
              <p className="mt-1 break-words text-[13.5px] text-[var(--k-text-muted)]">
                {t.w7.subtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              if (activeTab === "billing") void loadBillingTab();
              else if (activeTab === "rbac") void loadRbacTab();
              else if (activeTab === "enterprise") void loadEnterpriseTab();
              else void loadReferralsTab();
            }}
            aria-label="Refresh commercial view"
            className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)]"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Accessible Segmented Sub-Tab Rail */}
        <div
          role="tablist"
          aria-label="Commercial sections"
          className="mt-4 flex flex-wrap gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`w7-tab-${tab.id}`}
                onClick={() => switchTab(tab.id)}
                className={`inline-flex min-h-[44px] items-center gap-2 rounded-[10px] px-3.5 py-2 text-[13px] font-medium transition-all ${
                  active
                    ? "border border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                    : "border border-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-surface)]/60 hover:text-[var(--k-text)]"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden={true} />
                <span>{tab.label}</span>
                {!tab.enabled && <Badge tone="neutral">Off</Badge>}
              </button>
            );
          })}
        </div>
      </header>

      {/* TAB 1: BILLING & USAGE */}
      {activeTab === "billing" && (
        <div role="tabpanel" aria-label={t.w7.billingTab} className="space-y-6">
          {billingLoading ? (
            <SkeletonRows rows={4} />
          ) : billingDisabled ? (
            <div data-testid="w7-billing-gated" className={cardCls}>
              <EmptyState
                title="Billing V2 is disabled"
                description="Enable W7_DODO_LIFECYCLE_ENABLED / VITE_W7_BILLING_V2_ENABLED to manage plans and usage meters."
              />
            </div>
          ) : (
            <>
              {/* Usage Meters — Specular KPI Grid */}
              {meteringDisabled ? (
                <div data-testid="w7-metering-gated" className={cardCls}>
                  <EmptyState
                    title="Usage metering is disabled"
                    description="Enable W7_METERING_V2_ENABLED to view organization usage meters and quotas."
                  />
                </div>
              ) : (
                <section className={cardCls} aria-labelledby="w7-usage-heading">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        aria-hidden="true"
                      >
                        <FinOpsBreakerIcon size={18} />
                      </div>
                      <div className="min-w-0">
                        <h2
                          id="w7-usage-heading"
                          className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                        >
                          Usage Meters
                        </h2>
                        <p className="text-[12.5px] text-[var(--k-text-muted)]">
                          Active period:{" "}
                          <span className="font-mono text-[var(--k-text-secondary)]">
                            {usage?.period_ym || "current"}
                          </span>
                        </p>
                      </div>
                    </div>
                    <Badge tone="neutral">
                      {!usage || usage.overage_status === "disabled_off"
                        ? "Overage Off"
                        : usage.overage_status}
                    </Badge>
                  </div>

                  {(!usage || usage.overage_status === "disabled_off") && (
                    <div
                      data-testid="w7-overage-notice"
                      className="mt-4 flex items-start gap-2.5 rounded-[12px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-3 text-[12.5px] text-[var(--k-text-secondary)]"
                    >
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-warning)]"
                        aria-hidden="true"
                      />
                      <span className="min-w-0 break-words">{t.w7.overageOff}</span>
                    </div>
                  )}

                  <div className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                    {USAGE_METRIC_KEYS.map((metricKey) => {
                      const used = usage?.meters[metricKey] ?? 0;
                      const quota = usage?.quotas[metricKey] ?? null;
                      const pct =
                        typeof quota === "number" && quota > 0
                          ? Math.min(100, Math.round((used / quota) * 100))
                          : 0;
                      const fillTone =
                        pct >= 90
                          ? "bg-[var(--k-danger)]"
                          : pct >= 75
                            ? "bg-[var(--k-warning)]"
                            : "bg-[var(--k-accent)]";
                      return (
                        <div
                          key={metricKey}
                          data-testid={`w7-meter-${metricKey}`}
                          className="group min-w-0 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)] hover:shadow-[var(--k-shadow-card)]"
                        >
                          <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--k-text-muted)]">
                            <span className="truncate font-medium text-[var(--k-text-secondary)]">
                              {METER_LABELS[metricKey]}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] tabular-nums">
                              {quota !== null && quota !== undefined
                                ? `/ ${formatMeterValue(metricKey, quota)}`
                                : "Unlimited"}
                            </span>
                          </div>
                          <div className="mt-2 flex items-baseline justify-between gap-2">
                            <div className="font-mono text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)] tabular-nums">
                              {formatMeterValue(metricKey, used)}
                            </div>
                            {quota !== null && quota !== undefined && (
                              <span className="font-mono text-[11px] font-medium text-[var(--k-text-muted)] tabular-nums">
                                {pct}%
                              </span>
                            )}
                          </div>
                          <div className="mt-2.5 h-2 w-full overflow-hidden rounded-full border border-[var(--k-border-subtle)] bg-[var(--k-surface)]">
                            <div
                              className={`h-full rounded-full transition-all ${fillTone}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {/* Dodo Billing V2 Status & Controls */}
              {billingV2Disabled ? (
                <div data-testid="w7-dodo-billing-gated" className={cardCls}>
                  <EmptyState
                    title="Dodo Billing V2 lifecycle is disabled"
                    description="Enable W7_DODO_LIFECYCLE_ENABLED to manage plans, trials, refunds, and invoices."
                  />
                </div>
              ) : (
                <>
                  <section
                    data-testid="w7-billing-status-card"
                    className="min-w-0 overflow-hidden rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]"
                    aria-labelledby="w7-dodo-heading"
                  >
                    {/* Specular Mesh Status Band */}
                    <div className="k-mesh-bg border-b border-[var(--k-border)] p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h2
                            id="w7-dodo-heading"
                            className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                          >
                            Dodo Billing Subscription
                          </h2>
                          <p className="mt-1 break-words text-[12.5px] text-[var(--k-text-secondary)]">
                            Pro ${PRICING_NUMBERS.proMonthlyUsd}/mo or $
                            {PRICING_NUMBERS.proYearlyUsd}
                            /yr
                            {" · "}Team ${PRICING_NUMBERS.teamMonthlyUsd}/seat/mo or $
                            {PRICING_NUMBERS.teamYearlyUsd}/seat/yr · {PRICING_NUMBERS.trialDays}d
                            trial · 100% {PRICING_NUMBERS.refundDays}d refund
                          </p>
                        </div>
                        <Badge tone={billingStatusTone(billing?.subscription.status ?? "free")}>
                          {billing?.subscription.status ?? "free"}
                        </Badge>
                      </div>

                      <div className="mt-4 grid grid-cols-1 gap-3 text-[13px] sm:grid-cols-3">
                        <div className="min-w-0 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-surface)]/95 p-3.5 shadow-[var(--k-shadow-xs)]">
                          <div className="text-[11.5px] font-medium text-[var(--k-text-muted)]">
                            Current Plan
                          </div>
                          <div className="mt-1 font-semibold uppercase tracking-wide text-[var(--k-text)]">
                            {billing?.subscription.plan_code ?? "free"} ·{" "}
                            {billing?.subscription.billing_interval ?? "monthly"}
                          </div>
                        </div>
                        <div className="min-w-0 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-surface)]/95 p-3.5 shadow-[var(--k-shadow-xs)]">
                          <div className="text-[11.5px] font-medium text-[var(--k-text-muted)]">
                            Seats
                          </div>
                          <div className="mt-1 font-mono text-[16px] font-semibold text-[var(--k-text)] tabular-nums">
                            {billing?.subscription.seat_quantity ?? 1}
                          </div>
                        </div>
                        <div className="min-w-0 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-surface)]/95 p-3.5 shadow-[var(--k-shadow-xs)]">
                          <div className="text-[11.5px] font-medium text-[var(--k-text-muted)]">
                            Trial / Refund Window
                          </div>
                          <div className="mt-1 truncate font-mono text-[12px] font-medium text-[var(--k-text)]">
                            {billing?.subscription.status === "trialing" &&
                            billing.subscription.trial_ends_at
                              ? `Trial ends ${billing.subscription.trial_ends_at.slice(0, 10)}`
                              : billing?.subscription.cancel_at_period_end
                                ? "Cancels at period end"
                                : billing?.subscription.refundable_until &&
                                    billing.subscription.status !== "cancelled" &&
                                    billing.subscription.status !== "refunded"
                                  ? `Refundable until ${billing.subscription.refundable_until.slice(0, 10)}`
                                  : "Standard"}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="p-4 sm:p-5">
                      <form
                        onSubmit={requestChangePlanConfirm}
                        className="grid grid-cols-1 gap-3.5 sm:grid-cols-3"
                      >
                        <div className="min-w-0">
                          <label htmlFor="w7-plan-select" className={labelCls}>
                            Plan
                          </label>
                          <select
                            id="w7-plan-select"
                            value={selectedPlan}
                            onChange={(e) => setSelectedPlan(e.target.value as BillingV2PlanCode)}
                            className={inputCls}
                          >
                            <option value="free">Free ($0)</option>
                            <option value="pro">
                              Pro (${PRICING_NUMBERS.proMonthlyUsd}/mo · $
                              {PRICING_NUMBERS.proYearlyUsd}
                              /yr)
                            </option>
                            <option value="team">
                              Team (${PRICING_NUMBERS.teamMonthlyUsd}/seat/mo · $
                              {PRICING_NUMBERS.teamYearlyUsd}/seat/yr)
                            </option>
                            {(billing?.extended_plans ?? []).map((ext) => {
                              const yearlyLabel =
                                typeof ext.yearly_usd === "number" &&
                                ext.yearly_usd > 0 &&
                                ext.price_label &&
                                !ext.price_label.includes("/yr") &&
                                ext.price_label !== "Custom"
                                  ? ` · $${Number.isInteger(ext.yearly_usd) ? ext.yearly_usd : ext.yearly_usd.toFixed(2)}/seat/yr`
                                  : "";
                              return (
                                <option key={ext.code} value={ext.code}>
                                  {ext.name}
                                  {ext.price_label ? ` (${ext.price_label}${yearlyLabel})` : ""}
                                </option>
                              );
                            })}
                          </select>
                        </div>

                        <div className="min-w-0">
                          <label htmlFor="w7-interval-select" className={labelCls}>
                            Billing Interval
                          </label>
                          <select
                            id="w7-interval-select"
                            value={selectedInterval}
                            onChange={(e) =>
                              setSelectedInterval(e.target.value as BillingV2Interval)
                            }
                            className={inputCls}
                          >
                            <option value="monthly">Monthly</option>
                            <option value="yearly">Yearly</option>
                          </select>
                        </div>

                        <div className="min-w-0">
                          <label htmlFor="w7-seats-input" className={labelCls}>
                            Seats
                          </label>
                          <input
                            id="w7-seats-input"
                            type="number"
                            min={1}
                            max={1000}
                            value={seatQuantity}
                            onChange={(e) => setSeatQuantity(e.target.value)}
                            className={inputCls}
                          />
                        </div>

                        <div className="flex flex-wrap gap-2 pt-1 sm:col-span-3">
                          <button
                            type="submit"
                            data-testid="w7-change-plan-btn"
                            disabled={billingBusy}
                            className={primaryBtnCls}
                          >
                            Update Plan / Seats
                          </button>
                          <button
                            type="button"
                            data-testid="w7-start-trial-btn"
                            disabled={billingBusy}
                            onClick={() => void handleStartTrial()}
                            className={secondaryBtnCls}
                          >
                            Start 14-day Trial
                          </button>
                          <button
                            type="button"
                            data-testid="w7-cancel-btn"
                            disabled={billingBusy}
                            onClick={() =>
                              setPendingConfirm({
                                tone: "danger",
                                title: "Cancel subscription?",
                                description:
                                  "Schedule your subscription to cancel at the end of the current billing period. Paid features will stop after renewal expires.",
                                confirmLabel: "Cancel subscription",
                                run: handleCancelBilling,
                              })
                            }
                            className={secondaryBtnCls}
                          >
                            Cancel Subscription
                          </button>
                          <button
                            type="button"
                            data-testid="w7-refund-btn"
                            disabled={billingBusy}
                            onClick={() =>
                              setPendingConfirm({
                                tone: "danger",
                                requireText: "REFUND",
                                title: "Request 14-day 100% refund?",
                                description:
                                  "Refund your eligible payment under the 14-day guarantee. Active paid subscription access will be reversed.",
                                confirmLabel: "Confirm refund",
                                run: handleRefundBilling,
                              })
                            }
                            className={secondaryBtnCls}
                          >
                            Request 14d 100% Refund
                          </button>
                        </div>
                      </form>
                    </div>
                  </section>

                  {/* Invoices Table */}
                  <section className={cardCls} aria-labelledby="w7-invoices-heading">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2
                        id="w7-invoices-heading"
                        className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                      >
                        Invoices
                      </h2>
                      <Badge tone="neutral">{billing?.invoices.length ?? 0} total</Badge>
                    </div>
                    {!billing || billing.invoices.length === 0 ? (
                      <p className="mt-3 text-[13px] text-[var(--k-text-muted)]">
                        No billing v2 invoices recorded yet.
                      </p>
                    ) : (
                      <div
                        tabIndex={0}
                        aria-label="Billing v2 invoices table"
                        className="mt-3.5 w-full overflow-x-auto rounded-[12px] border border-[var(--k-border)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                      >
                        <table
                          data-testid="w7-invoices-table"
                          className="w-full min-w-[540px] border-collapse text-left text-[13px]"
                        >
                          <thead>
                            <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[11.5px] uppercase tracking-wider text-[var(--k-text-muted)]">
                              <th className="px-3.5 py-2.5 font-semibold">Invoice</th>
                              <th className="px-3.5 py-2.5 font-semibold">Plan</th>
                              <th className="px-3.5 py-2.5 font-semibold">Seats</th>
                              <th className="px-3.5 py-2.5 font-semibold">Amount</th>
                              <th className="px-3.5 py-2.5 font-semibold">Status</th>
                              <th className="px-3.5 py-2.5 font-semibold">Date</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[var(--k-border-subtle)] bg-[var(--k-surface)]">
                            {billing.invoices.map((inv) => (
                              <tr
                                key={inv.id}
                                className="text-[var(--k-text)] transition-colors hover:bg-[var(--k-bg-elevated)]/60"
                              >
                                <td className="px-3.5 py-2.5 font-mono text-[12px]">
                                  {inv.dodo_invoice_id}
                                </td>
                                <td className="px-3.5 py-2.5">
                                  {inv.plan_code} · {inv.billing_interval}
                                </td>
                                <td className="px-3.5 py-2.5 font-mono tabular-nums">
                                  {inv.seat_quantity}
                                </td>
                                <td className="px-3.5 py-2.5 font-mono font-medium tabular-nums">
                                  {formatCentsUsd(inv.amount_cents)}
                                </td>
                                <td className="px-3.5 py-2.5">
                                  <Badge tone={billingStatusTone(inv.status)}>{inv.status}</Badge>
                                </td>
                                <td className="px-3.5 py-2.5 font-mono text-[12px] text-[var(--k-text-muted)] tabular-nums">
                                  {inv.created_at.slice(0, 10)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* TAB 2: TEAM & RBAC — 2-Column Data-First Layout */}
      {activeTab === "rbac" && (
        <div role="tabpanel" aria-label={t.w7.rbacTab} className="space-y-6">
          {rbacLoading ? (
            <SkeletonRows rows={4} />
          ) : rbacDisabled ? (
            <div data-testid="w7-rbac-gated" className={cardCls}>
              <EmptyState
                title="Team & RBAC V2 is disabled"
                description="Enable W7_TEAM_RBAC_V2_ENABLED / VITE_W7_TEAM_RBAC_V2_ENABLED to manage 5-role bindings, groups, and ownership transfers."
              />
            </div>
          ) : (
            <>
              {/* Row 1: 5-Role Member Bindings (Data First) + Compact Assign Role Rail */}
              <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                <section
                  className={`${cardCls} xl:col-span-8`}
                  aria-labelledby="w7-rbac-roles-heading"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        aria-hidden="true"
                      >
                        <ZeroTrustHitlIcon size={18} />
                      </div>
                      <div className="min-w-0">
                        <h2
                          id="w7-rbac-roles-heading"
                          className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                        >
                          5-Role Member Bindings
                        </h2>
                        <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                          Roles: owner, admin, member, guest (room-scoped), and billing (invoices
                          only).
                        </p>
                      </div>
                    </div>
                    <Badge tone="neutral">{bindings.length} bindings</Badge>
                  </div>

                  <div className="mt-4 space-y-2.5">
                    {bindings.length === 0 ? (
                      <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No RBAC role bindings recorded yet.
                      </div>
                    ) : (
                      bindings.map((b) => (
                        <div
                          key={b.id || b.user_id}
                          data-testid={`w7-binding-${b.user_id}`}
                          className={`flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border p-3.5 transition-colors ${
                            b.status === "suspended"
                              ? "border-[var(--k-warning-border)] bg-[var(--k-bg-elevated)]"
                              : b.status === "removed"
                                ? "border-[var(--k-danger-border)] bg-[var(--k-bg-elevated)]"
                                : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)]"
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="break-all font-mono text-[13px] font-medium text-[var(--k-text)]">
                              {b.user_id}
                            </div>
                            {b.role === "guest" && b.room_scope.length > 0 && (
                              <div className="mt-1 break-all font-mono text-[11.5px] text-[var(--k-text-muted)]">
                                Rooms: {b.room_scope.join(", ")}
                              </div>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={b.role === "owner" ? "accent" : "neutral"}>{b.role}</Badge>
                            <Badge
                              tone={
                                b.status === "active"
                                  ? "success"
                                  : b.status === "suspended"
                                    ? "warning"
                                    : "danger"
                              }
                            >
                              {b.status}
                            </Badge>
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                <aside className={`${railCardCls} xl:col-span-4`} aria-label="Assign member role">
                  <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                    Assign Role
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Bind a user to an org role or room-scoped guest grant.
                  </p>
                  <form onSubmit={(e) => void handleAssignRole(e)} className="mt-3.5 space-y-3">
                    <div>
                      <label htmlFor="w7-rbac-user-id" className={labelCls}>
                        User ID
                      </label>
                      <input
                        id="w7-rbac-user-id"
                        type="text"
                        required
                        value={rbacUserId}
                        onChange={(e) => setRbacUserId(e.target.value)}
                        placeholder="usr_..."
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label htmlFor="w7-rbac-role" className={labelCls}>
                        Role
                      </label>
                      <select
                        id="w7-rbac-role"
                        value={rbacRole}
                        onChange={(e) => setRbacRole(e.target.value as RbacRole)}
                        className={inputCls}
                      >
                        {RBAC_ROLES.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    </div>
                    {rbacRole === "guest" && (
                      <div>
                        <label htmlFor="w7-rbac-room-scope" className={labelCls}>
                          Room Scope (comma-separated IDs)
                        </label>
                        <input
                          id="w7-rbac-room-scope"
                          type="text"
                          value={rbacRoomScope}
                          onChange={(e) => setRbacRoomScope(e.target.value)}
                          placeholder={rooms[0]?.id ?? "room_..."}
                          className={inputCls}
                        />
                      </div>
                    )}
                    <button
                      type="submit"
                      data-testid="w7-assign-role-btn"
                      disabled={rbacBusy || !rbacUserId.trim()}
                      className={`${primaryBtnCls} w-full`}
                    >
                      Assign Role
                    </button>
                  </form>
                </aside>
              </div>

              {/* Row 2: User Groups (Data First) + Compact Create Group Rail */}
              <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                <section className={`${cardCls} xl:col-span-8`} aria-labelledby="w7-groups-heading">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
                        aria-hidden="true"
                      >
                        <Users className="h-4 w-4" />
                      </div>
                      <h2
                        id="w7-groups-heading"
                        className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                      >
                        User Groups
                      </h2>
                    </div>
                    <Badge tone="neutral">{groups.length} groups</Badge>
                  </div>

                  <div className="mt-4 space-y-3">
                    {groups.length === 0 ? (
                      <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No groups created yet.
                      </div>
                    ) : (
                      groups.map((grp) => (
                        <div
                          key={grp.id}
                          data-testid={`w7-group-${grp.id}`}
                          className="min-w-0 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="break-words text-[14px] font-semibold text-[var(--k-text)]">
                                {grp.name}
                              </div>
                              {grp.description && (
                                <div className="break-words text-[12px] text-[var(--k-text-muted)]">
                                  {grp.description}
                                </div>
                              )}
                            </div>
                            <Badge tone="neutral">{grp.members.length} members</Badge>
                          </div>

                          {grp.members.length > 0 && (
                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                              {grp.members.map((uid) => (
                                <span
                                  key={uid}
                                  className="inline-flex max-w-full items-center gap-1.5 rounded-[10px] border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] shadow-[var(--k-shadow-xs)]"
                                >
                                  <Badge tone="accent">{uid}</Badge>
                                  <button
                                    type="button"
                                    data-testid={`w7-remove-group-member-${grp.id}-${uid}`}
                                    aria-label={`Remove ${uid} from ${grp.name}`}
                                    disabled={rbacBusy}
                                    onClick={() =>
                                      setPendingConfirm({
                                        tone: "danger",
                                        title: "Remove group member?",
                                        description: `Remove ${uid} from group "${grp.name}"?`,
                                        confirmLabel: "Remove member",
                                        run: () => handleRemoveGroupMember(grp.id, uid),
                                      })
                                    }
                                    className="rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-danger)] disabled:opacity-50"
                                  >
                                    Remove
                                  </button>
                                </span>
                              ))}
                            </div>
                          )}

                          <form
                            onSubmit={(e) => void handleAddGroupMember(e, grp.id)}
                            className="mt-3.5 flex flex-wrap items-end gap-2"
                          >
                            <div className="min-w-0 flex-1 basis-[180px]">
                              <label htmlFor={`w7-grp-member-${grp.id}`} className={labelCls}>
                                Add User ID to {grp.name}
                              </label>
                              <input
                                id={`w7-grp-member-${grp.id}`}
                                type="text"
                                value={groupMemberInputs[grp.id] ?? ""}
                                onChange={(e) =>
                                  setGroupMemberInputs((prev) => ({
                                    ...prev,
                                    [grp.id]: e.target.value,
                                  }))
                                }
                                placeholder="usr_..."
                                className={inputCls}
                              />
                            </div>
                            <button
                              type="submit"
                              data-testid={`w7-add-group-member-${grp.id}`}
                              disabled={rbacBusy || !(groupMemberInputs[grp.id] ?? "").trim()}
                              className={secondaryBtnCls}
                            >
                              Add Member
                            </button>
                          </form>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                <aside className={`${railCardCls} xl:col-span-4`} aria-label="Create user group">
                  <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                    Create Group
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Organize release approvers or project teams.
                  </p>
                  <form onSubmit={(e) => void handleCreateGroup(e)} className="mt-3.5 space-y-3">
                    <div>
                      <label htmlFor="w7-group-name" className={labelCls}>
                        Group Name
                      </label>
                      <input
                        id="w7-group-name"
                        type="text"
                        required
                        value={groupName}
                        onChange={(e) => setGroupName(e.target.value)}
                        placeholder="platform-reviewers"
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <label htmlFor="w7-group-desc" className={labelCls}>
                        Description
                      </label>
                      <input
                        id="w7-group-desc"
                        type="text"
                        value={groupDesc}
                        onChange={(e) => setGroupDesc(e.target.value)}
                        placeholder="Release approvers"
                        className={inputCls}
                      />
                    </div>
                    <button
                      type="submit"
                      data-testid="w7-create-group-btn"
                      disabled={rbacBusy || !groupName.trim()}
                      className={`${primaryBtnCls} w-full`}
                    >
                      Create Group
                    </button>
                  </form>
                </aside>
              </div>

              {/* Row 3: 2-Step Ownership Transfer (Data First) + Compact Initiate Transfer Rail */}
              <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                <section
                  className={`${cardCls} xl:col-span-8`}
                  aria-labelledby="w7-transfer-heading"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
                        aria-hidden="true"
                      >
                        <ZeroTrustHitlIcon size={18} />
                      </div>
                      <div className="min-w-0">
                        <h2
                          id="w7-transfer-heading"
                          className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                        >
                          2-Step Ownership Transfer
                        </h2>
                        <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                          Step 1 initiates a time-limited transfer; Step 2 requires explicit
                          acceptance by the target owner.
                        </p>
                      </div>
                    </div>
                    <Badge tone="neutral">{transfers.length} pending</Badge>
                  </div>

                  {issuedTransferToken && (
                    <div
                      data-testid="w7-transfer-token-banner"
                      className="mt-4 break-all rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-3.5 text-[12.5px] text-[var(--k-text)]"
                    >
                      One-time transfer token:{" "}
                      <code className="font-mono font-semibold">{issuedTransferToken}</code>
                    </div>
                  )}

                  <div className="mt-4 space-y-2.5">
                    {transfers.length === 0 ? (
                      <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No ownership transfers in progress.
                      </div>
                    ) : (
                      transfers.map((tr) => (
                        <div
                          key={tr.id}
                          data-testid={`w7-transfer-${tr.id}`}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5"
                        >
                          <div className="min-w-0 flex-1 text-[12.5px]">
                            <div className="flex flex-wrap items-center gap-1.5 break-all font-mono text-[var(--k-text)]">
                              <span>{tr.from_user_id}</span>
                              <ArrowRight
                                className="h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]"
                                aria-hidden="true"
                              />
                              <span>{tr.to_user_id}</span>
                            </div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--k-text-muted)]">
                              Expires {tr.expires_at.slice(0, 10)}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge
                              tone={
                                tr.status === "completed"
                                  ? "success"
                                  : tr.status === "pending"
                                    ? "warning"
                                    : billingStatusTone(tr.status)
                              }
                            >
                              {tr.status}
                            </Badge>
                            {tr.status === "pending" && (
                              <>
                                <input
                                  id={`w7-transfer-accept-token-${tr.id}`}
                                  aria-label={`Transfer token for ${tr.id}`}
                                  type="text"
                                  required
                                  value={acceptTokens[tr.id] ?? ""}
                                  onChange={(e) =>
                                    setAcceptTokens((prev) => ({
                                      ...prev,
                                      [tr.id]: e.target.value,
                                    }))
                                  }
                                  placeholder="Transfer token (required)"
                                  className="min-h-[44px] w-full min-w-0 max-w-full rounded-[12px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12.5px] text-[var(--k-text)] focus:border-[var(--k-focus-ring)] sm:w-44"
                                />
                                <button
                                  type="button"
                                  data-testid={`w7-accept-transfer-${tr.id}`}
                                  disabled={rbacBusy || !(acceptTokens[tr.id] ?? "").trim()}
                                  onClick={() =>
                                    setPendingConfirm({
                                      tone: "danger",
                                      title: "Accept ownership transfer?",
                                      description: `Transfer organization ownership from ${tr.from_user_id} to ${tr.to_user_id}?`,
                                      confirmLabel: "Accept transfer",
                                      run: () => handleAcceptTransfer(tr.id),
                                    })
                                  }
                                  className={primaryBtnCls}
                                >
                                  Accept Transfer
                                </button>
                                <button
                                  type="button"
                                  data-testid={`w7-cancel-transfer-${tr.id}`}
                                  disabled={rbacBusy}
                                  onClick={() =>
                                    setPendingConfirm({
                                      tone: "warning",
                                      title: "Cancel ownership transfer?",
                                      description: `Cancel the pending ownership transfer to ${tr.to_user_id}?`,
                                      confirmLabel: "Cancel transfer",
                                      run: () => handleCancelTransfer(tr.id),
                                    })
                                  }
                                  className={secondaryBtnCls}
                                >
                                  Cancel
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                <aside
                  className={`${railCardCls} xl:col-span-4`}
                  aria-label="Initiate ownership transfer"
                >
                  <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                    Initiate Transfer
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Generates a single-use acceptance token for the recipient.
                  </p>
                  <form
                    onSubmit={(e) => void handleInitiateTransfer(e)}
                    className="mt-3.5 space-y-3"
                  >
                    <div>
                      <label htmlFor="w7-transfer-to-user" className={labelCls}>
                        Target User ID
                      </label>
                      <input
                        id="w7-transfer-to-user"
                        type="text"
                        required
                        value={transferToUser}
                        onChange={(e) => setTransferToUser(e.target.value)}
                        placeholder="usr_next_owner"
                        className={inputCls}
                      />
                    </div>
                    <button
                      type="submit"
                      data-testid="w7-initiate-transfer-btn"
                      disabled={rbacBusy || !transferToUser.trim()}
                      className={`${primaryBtnCls} w-full`}
                    >
                      Initiate Transfer
                    </button>
                  </form>
                </aside>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 3: ENTERPRISE GOVERNANCE */}
      {activeTab === "enterprise" && (
        <div role="tabpanel" aria-label={t.w7.enterpriseTab} className="space-y-6">
          {(enterpriseDisabled || enterpriseSuiteDisabled) && (
            <div
              data-testid="w7-enterprise-gated-notice"
              className="flex items-start gap-2.5 rounded-[16px] border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-4 text-[13px] text-[var(--k-text-secondary)]"
            >
              <AlertTriangle
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-warning)]"
                aria-hidden="true"
              />
              <span className="min-w-0 break-words">{t.w7.enterpriseGated}</span>
            </div>
          )}

          {enterpriseLoading ? (
            <SkeletonRows rows={4} />
          ) : (
            !enterpriseDisabled && (
              <>
                {!enterpriseSuiteDisabled && (
                  <>
                    {/* OIDC / SAML SSO Config */}
                    <section className={cardCls} aria-labelledby="w7-sso-heading">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <div
                            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                            aria-hidden="true"
                          >
                            <ZeroTrustHitlIcon size={18} />
                          </div>
                          <div className="min-w-0">
                            <h2
                              id="w7-sso-heading"
                              className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                            >
                              SSO Configuration (OIDC / SAML)
                            </h2>
                            <p className="text-[12.5px] text-[var(--k-text-muted)]">
                              Enforce federated identity sign-in for verified organization domains.
                            </p>
                          </div>
                        </div>
                        <Badge tone={ssoEnabled ? "success" : "neutral"}>
                          {ssoEnabled ? "Enforced" : "Standby"}
                        </Badge>
                      </div>

                      <form
                        onSubmit={(e) => void handleSaveSso(e)}
                        className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2"
                      >
                        <div className="min-w-0">
                          <label htmlFor="w7-sso-protocol" className={labelCls}>
                            Protocol
                          </label>
                          <select
                            id="w7-sso-protocol"
                            value={ssoProtocol}
                            onChange={(e) => setSsoProtocol(e.target.value as SsoProtocol)}
                            className={inputCls}
                          >
                            <option value="oidc">OIDC</option>
                            <option value="saml">SAML</option>
                          </select>
                        </div>
                        <div className="min-w-0">
                          <label htmlFor="w7-sso-issuer" className={labelCls}>
                            Issuer URL
                          </label>
                          <input
                            id="w7-sso-issuer"
                            type="url"
                            required
                            value={ssoIssuer}
                            onChange={(e) => setSsoIssuer(e.target.value)}
                            placeholder="https://sso.kumiro.example"
                            className={inputCls}
                          />
                        </div>
                        <div className="min-w-0 sm:col-span-2">
                          <label htmlFor="w7-sso-domains" className={labelCls}>
                            Verified Domains (comma-separated)
                          </label>
                          <input
                            id="w7-sso-domains"
                            type="text"
                            value={ssoDomains}
                            onChange={(e) => setSsoDomains(e.target.value)}
                            placeholder="kumiro.example, corp.kumiro.example"
                            className={inputCls}
                          />
                        </div>
                        <div className="flex items-center gap-2.5">
                          <input
                            id="w7-sso-enabled"
                            type="checkbox"
                            checked={ssoEnabled}
                            onChange={(e) => setSsoEnabled(e.target.checked)}
                            className="h-5 w-5 shrink-0 rounded border-[var(--k-border-strong)] accent-[var(--k-accent)]"
                          />
                          <label
                            htmlFor="w7-sso-enabled"
                            className="text-[13px] font-medium text-[var(--k-text)]"
                          >
                            Enforce SSO for allowed domains
                          </label>
                        </div>
                        <div className="flex justify-end">
                          <button
                            type="submit"
                            data-testid="w7-save-sso-btn"
                            disabled={enterpriseBusy || !ssoIssuer.trim()}
                            className={primaryBtnCls}
                          >
                            Save SSO Config
                          </button>
                        </div>
                      </form>
                    </section>

                    {/* SCIM Token Issuer — Data-First 2-Column Split */}
                    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                      <section
                        className={`${cardCls} xl:col-span-8`}
                        aria-labelledby="w7-scim-heading"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-3">
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                              aria-hidden="true"
                            >
                              <KeyRound className="h-4 w-4" />
                            </div>
                            <h2
                              id="w7-scim-heading"
                              className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                            >
                              SCIM v2 Provisioning Tokens
                            </h2>
                          </div>
                          <Badge tone="neutral">{scimTokens.length} tokens</Badge>
                        </div>

                        {issuedScimToken && (
                          <div
                            data-testid="w7-scim-once-token"
                            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-3.5 text-[12.5px] text-[var(--k-text)]"
                          >
                            <div className="min-w-0 break-all">
                              <strong>Shown once:</strong>{" "}
                              <code className="font-mono font-semibold">{issuedScimToken}</code>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleCopyText("scim", issuedScimToken)}
                              className={secondaryBtnCls}
                            >
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{copiedCode === "scim" ? "Copied" : "Copy"}</span>
                            </button>
                          </div>
                        )}

                        <div className="mt-4 space-y-2.5">
                          {scimTokens.length === 0 ? (
                            <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                              No SCIM provisioning tokens issued yet.
                            </div>
                          ) : (
                            scimTokens.map((tok) => (
                              <div
                                key={tok.id}
                                data-testid={`w7-scim-row-${tok.id}`}
                                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[13px]"
                              >
                                <div className="min-w-0 break-all">
                                  <span className="font-medium text-[var(--k-text)]">
                                    {tok.name}
                                  </span>{" "}
                                  <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                                    ({tok.token_hint})
                                  </span>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <Badge tone={tok.status === "active" ? "success" : "danger"}>
                                    {tok.status}
                                  </Badge>
                                  {tok.status === "active" && (
                                    <button
                                      type="button"
                                      data-testid={`w7-revoke-scim-${tok.id}`}
                                      disabled={enterpriseBusy}
                                      onClick={() =>
                                        setPendingConfirm({
                                          tone: "danger",
                                          title: "Revoke SCIM token?",
                                          description: `Revoke "${tok.name}" (${tok.token_hint})? Provisioning clients using this token will lose access immediately.`,
                                          confirmLabel: "Revoke token",
                                          run: () => handleRevokeScimToken(tok.id),
                                        })
                                      }
                                      className={secondaryBtnCls}
                                    >
                                      Revoke
                                    </button>
                                  )}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </section>

                      <aside
                        className={`${railCardCls} xl:col-span-4`}
                        aria-label="Issue SCIM token"
                      >
                        <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                          Issue SCIM Token
                        </h3>
                        <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                          Bearer secret is revealed once upon creation.
                        </p>
                        <form
                          onSubmit={(e) => void handleIssueScimToken(e)}
                          className="mt-3.5 space-y-3"
                        >
                          <div>
                            <label htmlFor="w7-scim-name" className={labelCls}>
                              Token Name
                            </label>
                            <input
                              id="w7-scim-name"
                              type="text"
                              required
                              value={scimName}
                              onChange={(e) => setScimName(e.target.value)}
                              placeholder="Okta SCIM"
                              className={inputCls}
                            />
                          </div>
                          <button
                            type="submit"
                            data-testid="w7-issue-scim-btn"
                            disabled={enterpriseBusy || !scimName.trim()}
                            className={`${primaryBtnCls} w-full`}
                          >
                            Issue SCIM Token
                          </button>
                        </form>
                      </aside>
                    </div>

                    {/* Scheduled Audit Exports — Merkle Audit Chain Data-First 2-Column Split */}
                    <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                      <section
                        className={`${cardCls} xl:col-span-8`}
                        aria-labelledby="w7-audit-export-heading"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-3">
                            <div
                              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                              aria-hidden="true"
                            >
                              <MerkleAuditIcon size={18} />
                            </div>
                            <div className="min-w-0">
                              <h2
                                id="w7-audit-export-heading"
                                className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                              >
                                Scheduled Audit Exports
                              </h2>
                              <p className="text-[12.5px] text-[var(--k-text-muted)]">
                                Stream verifiable Merkle audit bundles to your SIEM or R2 bucket.
                              </p>
                            </div>
                          </div>
                          <Badge tone="neutral">{auditExports.length} schedules</Badge>
                        </div>

                        <div className="mt-4 space-y-2.5">
                          {auditExports.length === 0 ? (
                            <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                              No scheduled audit exports configured yet.
                            </div>
                          ) : (
                            auditExports.map((exp) => (
                              <div
                                key={exp.id}
                                data-testid={`w7-audit-export-${exp.id}`}
                                className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[13px]"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex flex-wrap items-center gap-2 font-medium text-[var(--k-text)]">
                                    <span className="break-all">
                                      {exp.cadence} · {exp.format} →{" "}
                                      <span className="font-mono">{exp.destination_ref}</span>
                                    </span>
                                    <Badge tone={exp.status === "paused" ? "warning" : "success"}>
                                      {exp.status}
                                    </Badge>
                                  </div>
                                  <div className="mt-1 font-mono text-[11.5px] text-[var(--k-text-muted)] tabular-nums">
                                    Last rows: {exp.last_row_count}
                                    {exp.last_exported_at
                                      ? ` · ${exp.last_exported_at.slice(0, 16)}`
                                      : ""}
                                  </div>
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    data-testid={`w7-run-export-${exp.id}`}
                                    disabled={enterpriseBusy || exp.status === "paused"}
                                    onClick={() => void handleRunAuditExport(exp.id)}
                                    className={secondaryBtnCls}
                                  >
                                    Run Export
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`w7-toggle-export-${exp.id}`}
                                    disabled={enterpriseBusy}
                                    onClick={() => void handleToggleAuditExport(exp)}
                                    className={secondaryBtnCls}
                                  >
                                    {exp.status === "paused" ? "Resume" : "Pause"}
                                  </button>
                                  <button
                                    type="button"
                                    data-testid={`w7-delete-export-${exp.id}`}
                                    disabled={enterpriseBusy}
                                    onClick={() =>
                                      setPendingConfirm({
                                        tone: "danger",
                                        title: "Delete audit export schedule?",
                                        description: `Delete the ${exp.cadence} ${exp.format} audit export to ${exp.destination_ref}?`,
                                        confirmLabel: "Delete schedule",
                                        run: () => handleDeleteAuditExport(exp.id),
                                      })
                                    }
                                    className={secondaryBtnCls}
                                  >
                                    Delete
                                  </button>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </section>

                      <aside
                        className={`${railCardCls} xl:col-span-4`}
                        aria-label="Schedule audit export"
                      >
                        <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                          Schedule Export
                        </h3>
                        <form
                          onSubmit={(e) => void handleCreateAuditExport(e)}
                          className="mt-3.5 space-y-3"
                        >
                          <div className="grid grid-cols-2 gap-2.5">
                            <div className="min-w-0">
                              <label htmlFor="w7-audit-cadence" className={labelCls}>
                                Cadence
                              </label>
                              <select
                                id="w7-audit-cadence"
                                value={auditCadence}
                                onChange={(e) =>
                                  setAuditCadence(e.target.value as AuditExportCadence)
                                }
                                className={inputCls}
                              >
                                <option value="daily">daily</option>
                                <option value="weekly">weekly</option>
                                <option value="monthly">monthly</option>
                              </select>
                            </div>
                            <div className="min-w-0">
                              <label htmlFor="w7-audit-format" className={labelCls}>
                                Format
                              </label>
                              <select
                                id="w7-audit-format"
                                value={auditFormat}
                                onChange={(e) =>
                                  setAuditFormat(e.target.value as AuditExportFormat)
                                }
                                className={inputCls}
                              >
                                <option value="jsonl">jsonl</option>
                                <option value="csv">csv</option>
                              </select>
                            </div>
                          </div>
                          <div>
                            <label htmlFor="w7-audit-dest" className={labelCls}>
                              Destination Ref
                            </label>
                            <input
                              id="w7-audit-dest"
                              type="text"
                              required
                              value={auditDest}
                              onChange={(e) => setAuditDest(e.target.value)}
                              placeholder="r2://audit-exports/siem"
                              className={inputCls}
                            />
                          </div>
                          <button
                            type="submit"
                            data-testid="w7-create-audit-export-btn"
                            disabled={enterpriseBusy || !auditDest.trim()}
                            className={`${primaryBtnCls} w-full`}
                          >
                            Schedule Export
                          </button>
                        </form>
                      </aside>
                    </div>
                  </>
                )}

                {/* Data Residency */}
                {residencyDisabled ? (
                  <div data-testid="w7-residency-gated" className={cardCls}>
                    <EmptyState
                      title="Data residency is disabled"
                      description="Enable DATA_RESIDENCY_ENABLED to configure regional Durable Object hints and R2 storage prefixes."
                    />
                  </div>
                ) : (
                  <section className={cardCls} aria-labelledby="w7-residency-heading">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <div
                          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-cyan-border)] bg-[var(--k-cyan-soft)] text-[var(--k-cyan-text)]"
                          aria-hidden="true"
                        >
                          <Globe className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <h2
                            id="w7-residency-heading"
                            className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                          >
                            Data Residency
                          </h2>
                          <p className="mt-0.5 break-all text-[12.5px] text-[var(--k-text-muted)]">
                            DO hint:{" "}
                            <code className="rounded bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[var(--k-text)]">
                              {residency?.do_location_hint ?? "auto"}
                            </code>{" "}
                            · R2 prefix:{" "}
                            <code className="rounded bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[var(--k-text)]">
                              {residency?.r2_prefix ?? `org-${orgId}/${residencyRegion || "auto"}/`}
                            </code>
                          </p>
                        </div>
                      </div>
                      <Badge tone="cyan">{residency?.region ?? residencyRegion}</Badge>
                    </div>
                    <form
                      onSubmit={(e) => void handleSaveResidency(e)}
                      className="mt-4 flex flex-wrap items-end gap-3"
                    >
                      <div className="min-w-0 flex-1 basis-[200px]">
                        <label htmlFor="w7-residency-region" className={labelCls}>
                          Region Preference
                        </label>
                        <select
                          id="w7-residency-region"
                          value={residencyRegion}
                          onChange={(e) =>
                            setResidencyRegion(e.target.value as DataResidencyRegion)
                          }
                          className={inputCls}
                        >
                          {DATA_RESIDENCY_REGIONS.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </div>
                      <button
                        type="submit"
                        data-testid="w7-save-residency-btn"
                        disabled={enterpriseBusy}
                        className={primaryBtnCls}
                      >
                        Save Residency
                      </button>
                    </form>
                  </section>
                )}
              </>
            )
          )}

          {/* Contact Sales Form (only rendered when enterprise controls are enabled) */}
          {!enterpriseDisabled && !enterpriseSuiteDisabled && (
            <section className={cardCls} aria-labelledby="w7-contact-sales-heading">
              <div className="flex min-w-0 items-center gap-3">
                <div
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
                  aria-hidden="true"
                >
                  <ConvergenceRoomIcon size={18} />
                </div>
                <div className="min-w-0">
                  <h2
                    id="w7-contact-sales-heading"
                    className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                  >
                    Contact Sales
                  </h2>
                  <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                    Request dedicated SSO, SCIM, or regional residency provisioning.
                  </p>
                </div>
              </div>
              <form
                onSubmit={(e) => void handleContactSales(e)}
                className="mt-4 grid grid-cols-1 gap-3.5 sm:grid-cols-2"
              >
                <div className="min-w-0">
                  <label htmlFor="w7-sales-company" className={labelCls}>
                    Company Name
                  </label>
                  <input
                    id="w7-sales-company"
                    type="text"
                    required
                    value={salesCompany}
                    onChange={(e) => setSalesCompany(e.target.value)}
                    placeholder="Placeholder Corp"
                    className={inputCls}
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor="w7-sales-email" className={labelCls}>
                    Work Email
                  </label>
                  <input
                    id="w7-sales-email"
                    type="email"
                    required
                    value={salesEmail}
                    onChange={(e) => setSalesEmail(e.target.value)}
                    placeholder="placeholder-lead@kumiro.example"
                    className={inputCls}
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor="w7-sales-seats" className={labelCls}>
                    Requested Seats
                  </label>
                  <input
                    id="w7-sales-seats"
                    type="number"
                    min={1}
                    value={salesSeats}
                    onChange={(e) => setSalesSeats(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div className="min-w-0">
                  <label htmlFor="w7-sales-region" className={labelCls}>
                    Preferred Region
                  </label>
                  <select
                    id="w7-sales-region"
                    value={salesRegion}
                    onChange={(e) => setSalesRegion(e.target.value as DataResidencyRegion)}
                    className={inputCls}
                  >
                    {DATA_RESIDENCY_REGIONS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="min-w-0 sm:col-span-2">
                  <label htmlFor="w7-sales-notes" className={labelCls}>
                    Requirements
                  </label>
                  <textarea
                    id="w7-sales-notes"
                    rows={2}
                    value={salesNotes}
                    onChange={(e) => setSalesNotes(e.target.value)}
                    placeholder="SSO/SCIM, compliance, or seat volume notes"
                    className={inputCls}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
                  {salesLeadId ? (
                    <span
                      data-testid="w7-sales-confirmation"
                      className="inline-flex items-center gap-1.5 break-all text-[12.5px] font-medium text-[var(--k-success)]"
                    >
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      Lead recorded: <code className="font-mono">{salesLeadId}</code>
                    </span>
                  ) : (
                    <span />
                  )}
                  <button
                    type="submit"
                    data-testid="w7-contact-sales-btn"
                    disabled={enterpriseBusy || !salesCompany.trim() || !salesEmail.trim()}
                    className={primaryBtnCls}
                  >
                    Contact Sales
                  </button>
                </div>
              </form>
            </section>
          )}
        </div>
      )}

      {/* TAB 4: REFERRALS — 2-Column Data-First Layout */}
      {activeTab === "referrals" && (
        <div role="tabpanel" aria-label={t.w7.referralsTab} className="space-y-6">
          {referralsLoading ? (
            <SkeletonRows rows={3} />
          ) : referralsDisabled ? (
            <div data-testid="w7-referrals-gated" className={cardCls}>
              <EmptyState
                title="Referrals are disabled"
                description="Enable W7_REFERRALS_ENABLED / VITE_W7_REFERRALS_ENABLED to generate referral codes and track attributions."
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
              {/* Primary Data Canvas: Codes & Attributions */}
              <div className="min-w-0 space-y-5 xl:col-span-8">
                <section className={cardCls} aria-labelledby="w7-referral-create-heading">
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <div
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        aria-hidden="true"
                      >
                        <Gift className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <h2
                          id="w7-referral-create-heading"
                          className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                        >
                          Referral &amp; Affiliate Codes
                        </h2>
                        <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
                          Attributions are logged for review. No automatic payouts are issued.
                        </p>
                      </div>
                    </div>
                    <span data-testid="w7-recorded-only-badge" className="max-w-full">
                      <Badge tone="warning">{t.w7.recordedOnlyBadge}</Badge>
                    </span>
                  </div>

                  <div className="mt-4 space-y-2.5">
                    {referralCodes.length === 0 ? (
                      <div className="rounded-[12px] border border-dashed border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] text-[var(--k-text-muted)]">
                        No referral codes generated yet.
                      </div>
                    ) : (
                      referralCodes.map((rc) => (
                        <div
                          key={rc.code}
                          data-testid={`w7-ref-code-${rc.code}`}
                          className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5"
                        >
                          <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <code className="break-all font-mono text-[13.5px] font-semibold text-[var(--k-text)]">
                              {rc.code}
                            </code>
                            <Badge tone="neutral">{rc.kind}</Badge>
                            <Badge tone={rc.status === "active" ? "success" : "warning"}>
                              {rc.status}
                            </Badge>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopyText(rc.code, rc.code)}
                            className={secondaryBtnCls}
                          >
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{copiedCode === rc.code ? "Copied" : "Copy"}</span>
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </section>

                <section className={cardCls} aria-labelledby="w7-attributions-heading">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2
                      id="w7-attributions-heading"
                      className="font-(family-name:--k-font-display) text-[16px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
                    >
                      Referral Attributions
                    </h2>
                    <Badge tone="neutral">{attributions.length} recorded</Badge>
                  </div>
                  {attributions.length === 0 ? (
                    <p className="mt-3 text-[13px] text-[var(--k-text-muted)]">
                      No referral attributions recorded yet.
                    </p>
                  ) : (
                    <div
                      tabIndex={0}
                      aria-label="Referral attributions table"
                      className="mt-3.5 w-full overflow-x-auto rounded-[12px] border border-[var(--k-border)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                    >
                      <table
                        data-testid="w7-referrals-table"
                        className="w-full min-w-[560px] border-collapse text-left text-[13px]"
                      >
                        <thead>
                          <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[11.5px] uppercase tracking-wider text-[var(--k-text-muted)]">
                            <th className="px-3.5 py-2.5 font-semibold">Code</th>
                            <th className="px-3.5 py-2.5 font-semibold">Referred Org</th>
                            <th className="px-3.5 py-2.5 font-semibold">Stage</th>
                            <th className="px-3.5 py-2.5 font-semibold">Payout Status</th>
                            <th className="px-3.5 py-2.5 font-semibold">Updated</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--k-border-subtle)] bg-[var(--k-surface)]">
                          {attributions.map((att) => (
                            <tr
                              key={att.id}
                              className="text-[var(--k-text)] transition-colors hover:bg-[var(--k-bg-elevated)]/60"
                            >
                              <td className="px-3.5 py-2.5 font-mono font-medium">{att.code}</td>
                              <td className="px-3.5 py-2.5 font-mono text-[12px]">
                                {att.referred_org_id}
                              </td>
                              <td className="px-3.5 py-2.5">
                                <Badge tone={att.stage === "paid" ? "success" : "accent"}>
                                  {att.stage}
                                </Badge>
                              </td>
                              <td className="px-3.5 py-2.5">
                                <Badge tone="warning">{t.w7.recordedOnlyBadge}</Badge>
                              </td>
                              <td className="px-3.5 py-2.5 font-mono text-[12px] text-[var(--k-text-muted)] tabular-nums">
                                {att.updated_at.slice(0, 10)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              </div>

              {/* Sticky Right Action Rail: Generate & Redeem */}
              <div className="min-w-0 space-y-5 xl:sticky xl:top-4 xl:col-span-4">
                <section className={cardCls} aria-label="Generate referral code">
                  <h3 className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]">
                    Generate Code
                  </h3>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Create a shareable referral or affiliate tracking code.
                  </p>
                  <form
                    onSubmit={(e) => void handleCreateReferralCode(e)}
                    className="mt-3.5 space-y-3"
                  >
                    <div>
                      <label htmlFor="w7-referral-kind" className={labelCls}>
                        Code Kind
                      </label>
                      <select
                        id="w7-referral-kind"
                        value={referralKind}
                        onChange={(e) =>
                          setReferralKind(e.target.value as "referral" | "affiliate")
                        }
                        className={inputCls}
                      >
                        <option value="referral">referral</option>
                        <option value="affiliate">affiliate</option>
                      </select>
                    </div>
                    <button
                      type="submit"
                      data-testid="w7-create-referral-btn"
                      disabled={referralBusy}
                      className={`${primaryBtnCls} w-full`}
                    >
                      Generate Code
                    </button>
                  </form>
                </section>

                <section className={cardCls} aria-labelledby="w7-referral-redeem-heading">
                  <h2
                    id="w7-referral-redeem-heading"
                    className="font-(family-name:--k-font-display) text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--k-text)]"
                  >
                    Redeem Referral Code
                  </h2>
                  <p className="mt-0.5 text-[12px] text-[var(--k-text-muted)]">
                    Attribute your workspace to an active referral or affiliate code.
                  </p>

                  {referredBy && (
                    <div
                      data-testid="w7-referred-by-banner"
                      className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-3 text-[12.5px] text-[var(--k-text)]"
                    >
                      <span className="min-w-0 break-all">
                        Attributed code:{" "}
                        <code className="font-mono font-semibold">{referredBy.code}</code>
                      </span>
                      <Badge tone={referredBy.stage === "paid" ? "success" : "accent"}>
                        {referredBy.stage}
                      </Badge>
                    </div>
                  )}

                  <form
                    onSubmit={(e) => void handleRedeemReferralCode(e)}
                    className="mt-3.5 space-y-3"
                  >
                    <div>
                      <label htmlFor="w7-redeem-referral-code" className={labelCls}>
                        Referral Code
                      </label>
                      <input
                        id="w7-redeem-referral-code"
                        type="text"
                        required
                        value={redeemCode}
                        onChange={(e) => setRedeemCode(e.target.value)}
                        placeholder="KMR-..."
                        maxLength={32}
                        className={inputCls}
                      />
                    </div>
                    <button
                      type="submit"
                      data-testid="w7-redeem-referral-btn"
                      disabled={referralBusy || !redeemCode.trim()}
                      className={`${primaryBtnCls} w-full`}
                    >
                      Redeem Code
                    </button>
                  </form>
                </section>
              </div>
            </div>
          )}
        </div>
      )}
      <ConfirmDialog
        open={pendingConfirm !== null}
        tone={pendingConfirm?.tone ?? "default"}
        title={pendingConfirm?.title ?? ""}
        description={pendingConfirm?.description ?? ""}
        confirmLabel={pendingConfirm?.confirmLabel ?? "Confirm"}
        requireText={pendingConfirm?.requireText}
        busy={confirmBusy}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={async () => {
          const action = pendingConfirm;
          if (!action) return;
          try {
            await action.run();
          } finally {
            setPendingConfirm(null);
          }
        }}
      />
    </div>
  );
}

export default W7CommercialPage;
