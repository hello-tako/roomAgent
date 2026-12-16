import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Store,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { errorText } from "../api/kumiro";
import {
  createMarketplaceListing,
  createMarketplaceReview,
  installMarketplaceListing,
  isW5FeatureDisabledError,
  listMarketplaceListings,
  moderateMarketplaceListing,
  type MarketplaceListingKind,
  type MarketplaceListingRecord,
  type ModerationStatus,
} from "../api/w5";
import { useI18n } from "../shared/i18n";
import { ConvergenceRoomIcon, OrchestratorNodeIcon, PackIcon } from "../shared/kumiro-icons";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

type KindFilter = "all" | MarketplaceListingKind;
type StatusFilter = "all" | ModerationStatus;

export const SAMPLE_AGENT_MANIFEST_JSON = JSON.stringify(
  {
    id: "community-triage-agent",
    version: "1.0.0",
    name: "Community Triage Agent",
    instructions: "Triage incoming room updates, summarize blockers, and propose next tasks.",
    tools: ["room_post", "task_create"],
  },
  null,
  2,
);

export const SAMPLE_PACK_MANIFEST_JSON = JSON.stringify(
  {
    schema_version: "1.0",
    id: "community-triage-pack",
    name: "Community Triage Pack",
    tagline: "Structured multi-agent incident triage and approval workflow.",
    version: "1.0.0",
    category: "itops",
    summary:
      "Declarative incident triage workflow with structured roles and human release approval.",
    room_template: {
      slug: "community-triage-room",
      default_name: "Community Triage Room",
      brief:
        "Coordinate inbound triage, root-cause summaries, and human approval before external escalation.",
      default_view: "board",
    },
    suggested_roles: [
      {
        role_id: "triage_lead",
        label: "Triage Lead",
        instructions:
          "Classify incoming items by severity, summarize blockers, and propose next steps.",
        recommended_clients: ["claude-code", "gemini-cli"],
      },
    ],
    tools: ["room_post", "task_create"],
    workflow_steps: [
      {
        id: "triage_intake",
        title: "Classify & Summarize Intake",
        owner_role: "triage_lead",
        output_kind: "triage_summary",
        sample_output: "P1 incident triaged with reproducible checklist and proposed owner.",
      },
    ],
    approval_gates: [
      {
        step_id: "triage_intake",
        action_kind: "publish_triage_plan",
        requires_human_approval: true,
      },
    ],
    artifact_templates: [
      {
        id: "triage_report",
        title: "Incident Triage Report",
        media_type: "text/markdown",
      },
    ],
    docs_md:
      "# Community Triage Pack\n\nCoordinates structured room triage with explicit human approval gates.",
    starter_prompts: ["Triage the latest room updates and prepare an action plan for review."],
  },
  null,
  2,
);

function moderationTone(
  status: ModerationStatus,
): "neutral" | "accent" | "warning" | "success" | "danger" {
  switch (status) {
    case "approved":
      return "success";
    case "pending":
      return "warning";
    case "rejected":
      return "danger";
    default:
      return "neutral";
  }
}

export function W5MarketplacePage() {
  const { orgId, rooms } = useConsole();
  const { t } = useI18n();
  const { pushToast } = useToast();

  const [listings, setListings] = useState<MarketplaceListingRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [featureDisabled, setFeatureDisabled] = useState(false);
  const [canModerate, setCanModerate] = useState<boolean | undefined>(undefined);

  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedRoomId, setSelectedRoomId] = useState("");
  const [installedByScope, setInstalledByScope] = useState<Record<string, boolean>>({});
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [moderatingId, setModeratingId] = useState<string | null>(null);

  const didAutoSelectRoomRef = useRef(false);
  const lastOrgIdRef = useRef(orgId);
  const loadSeqRef = useRef(0);

  // Submit modal
  const [submitOpen, setSubmitOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitKind, setSubmitKind] = useState<MarketplaceListingKind>("agent");
  const [submitName, setSubmitName] = useState("");
  const [submitSlug, setSubmitSlug] = useState("");
  const [submitVersion, setSubmitVersion] = useState("1.0.0");
  const [submitSummary, setSubmitSummary] = useState("");
  const [submitManifest, setSubmitManifest] = useState(SAMPLE_AGENT_MANIFEST_JSON);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // Inline review drawer per listing
  const [reviewListingId, setReviewListingId] = useState<string | null>(null);
  const [reviewRating, setReviewRating] = useState(5);
  const [reviewComment, setReviewComment] = useState("");
  const [submittingReview, setSubmittingReview] = useState(false);

  useEffect(() => {
    document.title = `${t.w5.marketplaceTitle} - Kumiro Console`;
  }, [t.w5.marketplaceTitle]);

  useEffect(() => {
    if (lastOrgIdRef.current !== orgId) {
      lastOrgIdRef.current = orgId;
      didAutoSelectRoomRef.current = false;
    }
    if (rooms.length === 0) return;
    if (!didAutoSelectRoomRef.current && !selectedRoomId) {
      didAutoSelectRoomRef.current = true;
      setSelectedRoomId(rooms[0]?.id ?? "");
      return;
    }
    if (selectedRoomId && !rooms.some((r) => r.id === selectedRoomId)) {
      setSelectedRoomId(rooms[0]?.id ?? "");
    }
  }, [orgId, rooms, selectedRoomId]);

  const loadListings = useCallback(async () => {
    if (!orgId) return;
    const seq = ++loadSeqRef.current;
    const scopeKey = selectedRoomId || "__org__";
    setLoading(true);
    setFeatureDisabled(false);
    try {
      const res = await listMarketplaceListings(orgId, {
        kind: kindFilter !== "all" ? kindFilter : undefined,
        status: statusFilter !== "all" ? statusFilter : undefined,
        room_id: selectedRoomId || undefined,
      });
      if (seq !== loadSeqRef.current) return;
      setListings(res.listings);
      setCanModerate(res.can_moderate);
      setInstalledByScope((prev) => {
        const hasServerList = Array.isArray(res.installed_listing_ids);
        const hasPerItemFlag = res.listings.some((item) => typeof item.installed === "boolean");
        if (!hasServerList && !hasPerItemFlag) {
          return prev;
        }
        const next = { ...prev };
        const serverSet = new Set(res.installed_listing_ids ?? []);
        if (hasServerList) {
          for (const key of Object.keys(next)) {
            if (key.startsWith(`${scopeKey}:`)) {
              delete next[key];
            }
          }
          for (const id of serverSet) {
            next[`${scopeKey}:${id}`] = true;
          }
        }
        for (const item of res.listings) {
          if (item.installed === true) {
            next[`${scopeKey}:${item.id}`] = true;
          } else if (item.installed === false && !serverSet.has(item.id)) {
            delete next[`${scopeKey}:${item.id}`];
          }
        }
        return next;
      });
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (isW5FeatureDisabledError(err)) {
        setFeatureDisabled(true);
        setListings([]);
      } else {
        pushToast({ tone: "error", title: errorText(err, "Failed to load marketplace") });
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [kindFilter, orgId, pushToast, selectedRoomId, statusFilter]);

  useEffect(() => {
    void loadListings();
  }, [loadListings]);

  const filteredListings = useMemo(() => {
    return listings.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (statusFilter !== "all" && item.moderation_status !== statusFilter) return false;
      return true;
    });
  }, [kindFilter, listings, statusFilter]);

  const handleSubmitKindChange = (nextKind: MarketplaceListingKind) => {
    setSubmitKind(nextKind);
    setSubmitManifest((prev) => {
      const trimmed = prev.trim();
      if (
        trimmed === "" ||
        trimmed === SAMPLE_AGENT_MANIFEST_JSON.trim() ||
        trimmed === SAMPLE_PACK_MANIFEST_JSON.trim()
      ) {
        return nextKind === "pack" ? SAMPLE_PACK_MANIFEST_JSON : SAMPLE_AGENT_MANIFEST_JSON;
      }
      return prev;
    });
  };

  const handleSubmitListing = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId) return;
    setSubmitError(null);
    const name = submitName.trim();
    const summary = submitSummary.trim();
    const version = submitVersion.trim() || "1.0.0";
    const slug =
      submitSlug.trim() ||
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
    if (!name || !slug || !summary) {
      setSubmitError("Name, slug, and summary are required.");
      return;
    }
    let parsedManifest: Record<string, unknown>;
    try {
      const parsed = JSON.parse(submitManifest) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setSubmitError("Manifest JSON must be an object.");
        return;
      }
      parsedManifest = parsed as Record<string, unknown>;
    } catch {
      setSubmitError("Invalid JSON in manifest.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await createMarketplaceListing(orgId, {
        slug,
        kind: submitKind,
        name,
        summary,
        version,
        manifest: parsedManifest,
      });
      setListings((prev) => [res.listing, ...prev.filter((item) => item.id !== res.listing.id)]);
      setSubmitOpen(false);
      setSubmitName("");
      setSubmitSlug("");
      setSubmitSummary("");
      setSubmitKind("agent");
      setSubmitManifest(SAMPLE_AGENT_MANIFEST_JSON);
      pushToast({ tone: "success", title: "Listing submitted for moderation" });
    } catch (err) {
      setSubmitError(errorText(err, "Submission failed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleModerate = async (listingId: string, decision: "approved" | "rejected") => {
    if (!orgId) return;
    setModeratingId(listingId);
    try {
      const res = await moderateMarketplaceListing(orgId, listingId, { decision });
      setListings((prev) =>
        prev.map((item) => (item.id === listingId ? { ...item, ...res.listing } : item)),
      );
      pushToast({ tone: "success", title: `Listing ${decision}` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Moderation update failed") });
    } finally {
      setModeratingId(null);
    }
  };

  const handleInstall = async (listing: MarketplaceListingRecord) => {
    if (!orgId) return;
    const targetRoomId = selectedRoomId;
    const targetScope = targetRoomId || "__org__";
    setInstallingId(listing.id);
    try {
      const res = await installMarketplaceListing(
        orgId,
        listing.id,
        targetRoomId ? { room_id: targetRoomId } : undefined,
      );
      setInstalledByScope((prev) => ({ ...prev, [`${targetScope}:${listing.id}`]: true }));
      setListings((prev) =>
        prev.map((item) =>
          item.id === listing.id
            ? res.listing
              ? { ...item, ...res.listing }
              : { ...item, install_count: item.install_count + 1 }
            : item,
        ),
      );
      pushToast({ tone: "success", title: `${listing.name} installed` });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Install failed") });
    } finally {
      setInstallingId(null);
    }
  };

  const handleReviewSubmit = async (e: FormEvent, listingId: string) => {
    e.preventDefault();
    if (!orgId) return;
    setSubmittingReview(true);
    try {
      const res = await createMarketplaceReview(orgId, listingId, {
        rating: reviewRating,
        comment: reviewComment.trim(),
      });
      setListings((prev) =>
        prev.map((item) => {
          if (item.id !== listingId) return item;
          if (res.listing) return { ...item, ...res.listing };
          const nextCount = item.rating_count + 1;
          const nextAvg =
            (item.rating_avg * item.rating_count + reviewRating) / Math.max(1, nextCount);
          return { ...item, rating_count: nextCount, rating_avg: nextAvg };
        }),
      );
      setReviewListingId(null);
      setReviewComment("");
      setReviewRating(5);
      pushToast({ tone: "success", title: "Review saved" });
    } catch (err) {
      pushToast({ tone: "error", title: errorText(err, "Review failed") });
    } finally {
      setSubmittingReview(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[1280px] min-w-0 space-y-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <ConvergenceRoomIcon size={20} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[11.5px] font-semibold text-[var(--k-accent)]">
              <Store className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate font-mono uppercase tracking-wider">
                Community Marketplace
              </span>
            </div>
            <h1 className="mt-0.5 text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)] break-words">
              {t.w5.marketplaceTitle}
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)] break-words">
              {t.w5.marketplaceSubtitle}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="open-submit-listing"
            onClick={() => {
              setSubmitError(null);
              setSubmitOpen(true);
            }}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            <span>{t.w5.submitListingBtn}</span>
          </button>
          <button
            type="button"
            onClick={() => void loadListings()}
            aria-label="Refresh marketplace"
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </header>

      {/* Filter & Target Room Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-xs)]">
        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="Filter by kind"
        >
          {(["all", "agent", "pack"] as const).map((k) => {
            const active = kindFilter === k;
            return (
              <button
                key={k}
                type="button"
                aria-pressed={active}
                onClick={() => setKindFilter(k)}
                className={`min-h-[44px] rounded-full border px-3.5 py-1.5 text-[12.5px] font-semibold capitalize transition-colors sm:min-h-[36px] ${
                  active
                    ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                    : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                }`}
              >
                {k === "all" ? "All" : k}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label
            htmlFor="w5-mkt-status-filter"
            className="font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
          >
            Status
          </label>
          <select
            id="w5-mkt-status-filter"
            aria-label="Moderation status filter"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
            className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] sm:min-h-[38px]"
          >
            <option value="all">All</option>
            <option value="approved">Approved</option>
            <option value="pending">Pending</option>
            <option value="rejected">Rejected</option>
          </select>

          <label
            htmlFor="w5-mkt-room-select"
            className="font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
          >
            {t.w5.selectRoom}
          </label>
          <select
            id="w5-mkt-room-select"
            aria-label={t.w5.selectRoom}
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            className="min-h-[44px] max-w-[180px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] sm:min-h-[38px]"
          >
            <option value="">Workspace default</option>
            {rooms.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      {featureDisabled && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3.5 text-[13.5px] text-[var(--k-text-secondary)]"
        >
          <AlertTriangle
            className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-warning)]"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-medium text-[var(--k-text)]">W5 Marketplace Disabled</div>
            <p className="mt-0.5 mb-0 text-[13px] text-[var(--k-text-muted)]">
              Enable W5 marketplace flags to browse, moderate, and install community listings.
            </p>
          </div>
        </div>
      )}

      {loading ? (
        <SkeletonRows rows={4} />
      ) : filteredListings.length === 0 ? (
        <EmptyState title={t.w5.marketplaceTitle} description={t.w5.emptyListings} />
      ) : (
        <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {filteredListings.map((listing) => {
            const currentScope = selectedRoomId || "__org__";
            const isInstalled = !!installedByScope[`${currentScope}:${listing.id}`];
            const isInstalling = installingId === listing.id;
            const isModerating = moderatingId === listing.id;
            const reviewOpen = reviewListingId === listing.id;
            return (
              <article
                key={listing.id}
                data-testid={`marketplace-card-${listing.id}`}
                className="flex min-w-0 flex-col justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] transition-all duration-[var(--k-motion)] hover:-translate-y-0.5 hover:border-[var(--k-accent-border)] hover:shadow-[var(--k-shadow)]"
              >
                <div className="min-w-0 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                        {listing.kind === "pack" ? (
                          <PackIcon id={listing.slug} size={20} />
                        ) : (
                          <OrchestratorNodeIcon size={20} />
                        )}
                      </div>
                      <div className="min-w-0">
                        <h2 className="m-0 text-[16px] font-bold tracking-[-0.015em] text-[var(--k-text)] break-words">
                          {listing.name}
                        </h2>
                        <div className="mt-0.5 font-mono text-[11px] text-[var(--k-text-muted)] break-all">
                          {listing.slug} v{listing.version}
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone="accent">{listing.kind}</Badge>
                      <Badge tone={moderationTone(listing.moderation_status)}>
                        {listing.moderation_status}
                      </Badge>
                      {listing.price_cents === 0 && <Badge tone="success">{t.w5.freeBadge}</Badge>}
                    </div>
                  </div>

                  <p className="m-0 text-[13px] leading-relaxed text-[var(--k-text-secondary)] break-words">
                    {listing.summary}
                  </p>

                  <div className="flex flex-wrap items-center gap-3 rounded-[12px] border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-text-muted)]">
                    <span className="inline-flex items-center gap-1 text-[var(--k-text)]">
                      <Star className="h-3.5 w-3.5 text-[var(--k-warning)]" aria-hidden="true" />
                      <span>
                        {`${Number(listing.rating_avg || 0).toFixed(1)} (${listing.rating_count})`}
                      </span>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{listing.install_count}</span>
                    </span>
                  </div>
                </div>

                <div className="min-w-0 space-y-3 border-t border-[var(--k-border-subtle)] pt-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {listing.moderation_status === "approved" && (
                      <button
                        type="button"
                        disabled={isInstalling || isInstalled}
                        data-testid={`install-listing-${listing.id}`}
                        onClick={() => void handleInstall(listing)}
                        className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
                      >
                        {isInstalled ? (
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>{isInstalled ? t.w5.installedBtn : t.w5.installBtn}</span>
                      </button>
                    )}

                    {listing.moderation_status === "pending" && canModerate !== false && (
                      <>
                        <button
                          type="button"
                          disabled={isModerating}
                          data-testid={`approve-listing-${listing.id}`}
                          onClick={() => void handleModerate(listing.id, "approved")}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t.w5.approveBtn}</span>
                        </button>
                        <button
                          type="button"
                          disabled={isModerating}
                          data-testid={`reject-listing-${listing.id}`}
                          onClick={() => void handleModerate(listing.id, "rejected")}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-danger)] disabled:opacity-50"
                        >
                          <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t.w5.rejectBtn}</span>
                        </button>
                      </>
                    )}

                    {listing.moderation_status === "approved" && (
                      <button
                        type="button"
                        data-testid={`open-review-${listing.id}`}
                        onClick={() => setReviewListingId(reviewOpen ? null : listing.id)}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                      >
                        <Star className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t.w5.reviewBtn}</span>
                      </button>
                    )}
                  </div>

                  {reviewOpen && (
                    <form
                      onSubmit={(e) => void handleReviewSubmit(e, listing.id)}
                      className="min-w-0 space-y-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                    >
                      <div className="min-w-0">
                        <label
                          htmlFor={`w5-rev-rating-${listing.id}`}
                          className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
                        >
                          {t.w5.ratingLabel}
                        </label>
                        <select
                          id={`w5-rev-rating-${listing.id}`}
                          value={reviewRating}
                          onChange={(e) => setReviewRating(Number(e.target.value))}
                          className="min-h-[44px] w-full rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[13px] text-[var(--k-text)]"
                        >
                          {[5, 4, 3, 2, 1].map((n) => (
                            <option key={n} value={n}>
                              {n} / 5
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="min-w-0">
                        <label
                          htmlFor={`w5-rev-comment-${listing.id}`}
                          className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
                        >
                          {t.w5.commentLabel}
                        </label>
                        <input
                          id={`w5-rev-comment-${listing.id}`}
                          type="text"
                          value={reviewComment}
                          onChange={(e) => setReviewComment(e.target.value)}
                          placeholder="Helpful workflow template"
                          className="min-h-[44px] w-full rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[13px] text-[var(--k-text)]"
                        />
                      </div>

                      <div className="flex justify-end">
                        <button
                          type="submit"
                          disabled={submittingReview}
                          data-testid={`submit-review-${listing.id}`}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg bg-[var(--k-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
                        >
                          <span>{t.w5.reviewBtn}</span>
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Modal
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        title={t.w5.submitListingBtn}
        subtitle={t.w5.marketplaceSubtitle}
      >
        <form onSubmit={handleSubmitListing} className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label
                htmlFor="w5-mkt-kind"
                className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
              >
                {t.w5.kindLabel}
              </label>
              <select
                id="w5-mkt-kind"
                value={submitKind}
                onChange={(e) => handleSubmitKindChange(e.target.value as MarketplaceListingKind)}
                className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
              >
                <option value="agent">agent</option>
                <option value="pack">pack</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="w5-mkt-version"
                className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
              >
                {t.w5.versionLabel}
              </label>
              <input
                id="w5-mkt-version"
                type="text"
                required
                value={submitVersion}
                onChange={(e) => setSubmitVersion(e.target.value)}
                className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="w5-mkt-name"
              className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
            >
              {t.w5.nameLabel}
            </label>
            <input
              id="w5-mkt-name"
              type="text"
              required
              value={submitName}
              onChange={(e) => setSubmitName(e.target.value)}
              placeholder="Community Triage Agent"
              className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
            />
          </div>

          <div>
            <label
              htmlFor="w5-mkt-slug"
              className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
            >
              {t.w5.slugLabel}
            </label>
            <input
              id="w5-mkt-slug"
              type="text"
              value={submitSlug}
              onChange={(e) => setSubmitSlug(e.target.value)}
              placeholder="community-triage-agent"
              className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
            />
          </div>

          <div>
            <label
              htmlFor="w5-mkt-summary"
              className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
            >
              {t.w5.summaryLabel}
            </label>
            <input
              id="w5-mkt-summary"
              type="text"
              required
              value={submitSummary}
              onChange={(e) => setSubmitSummary(e.target.value)}
              placeholder="Triages inbound requests and creates structured tasks."
              className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)]"
            />
          </div>

          <div>
            <label
              htmlFor="w5-mkt-manifest"
              className="mb-1 block text-[12px] font-medium text-[var(--k-text-muted)]"
            >
              {t.w5.manifestLabel}
            </label>
            <textarea
              id="w5-mkt-manifest"
              rows={5}
              value={submitManifest}
              onChange={(e) => setSubmitManifest(e.target.value)}
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[12px] text-[var(--k-text)]"
            />
          </div>

          {submitError && (
            <p role="alert" className="m-0 text-[12.5px] text-[var(--k-danger)]">
              {submitError}
            </p>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setSubmitOpen(false)}
              className="min-h-[44px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] text-[var(--k-text)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              data-testid="submit-marketplace-listing"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t.w5.submitListingBtn}</span>
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export default W5MarketplacePage;
