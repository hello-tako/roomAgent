import {
  ArrowRight,
  Bell,
  BellOff,
  Compass,
  Layers,
  LayoutList,
  Palette,
  Plus,
  Rocket,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  getPwaStatus,
  listPushSubscriptions,
  loadHubSummary,
  readW6Text,
  subscribe,
  unsubscribe,
  type HubSummary,
  type PushSubscriptionRecord,
} from "../api/w6";
import { CONSOLE_URL, isW6PackOnboardingEnabled } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  CrdtLiveStageIcon,
  DeterministicLeaseIcon,
  OrchestratorNodeIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { registerKumiroServiceWorker } from "../shared/pwa";
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll("-", "+").replaceAll("_", "/");
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBufferToBase64Url(buffer: ArrayBuffer | null): string | undefined {
  if (!buffer) return undefined;
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

const SW_READY_TIMEOUT_MS = 1500;

async function resolveReadyServiceWorker(
  fallbackReg: ServiceWorkerRegistration,
  timeoutMs = SW_READY_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration> {
  const readyPromise = navigator.serviceWorker?.ready;
  if (!readyPromise || typeof readyPromise.then !== "function") {
    return fallbackReg;
  }
  let timerId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedFallback = new Promise<ServiceWorkerRegistration>((resolve) => {
      timerId = setTimeout(() => resolve(fallbackReg), timeoutMs);
    });
    return await Promise.race([readyPromise, timedFallback]);
  } catch {
    return fallbackReg;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

export function W6WorkspaceHubPage() {
  const { orgId, activeWorkspace, rooms: consoleRooms, openNewRoomModal } = useConsole();
  const { t } = useI18n();
  const w6 = readW6Text(t);
  const { pushToast } = useToast();

  const [summary, setSummary] = useState<HubSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [pushSubs, setPushSubs] = useState<PushSubscriptionRecord[]>([]);
  const [selectedPushRoomId, setSelectedPushRoomId] = useState("");
  const [pushBusy, setPushBusy] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<string | null>(null);

  const loadHub = useCallback(async () => {
    if (!orgId) return;
    setLoading(true);
    try {
      const next = await loadHubSummary(orgId);
      setSummary(next);
    } finally {
      setLoading(false);
    }
  }, [orgId]);

  useEffect(() => {
    document.title = `${w6.hub.title} · Kumiro Console`;
  }, [w6.hub.title]);

  useEffect(() => {
    void loadHub();
  }, [loadHub]);

  const rooms = useMemo(() => {
    if (summary && summary.rooms.length > 0) return summary.rooms;
    return summary ? summary.rooms : consoleRooms;
  }, [consoleRooms, summary]);

  useEffect(() => {
    if (rooms.length === 0) {
      setSelectedPushRoomId("");
      return;
    }
    if (!selectedPushRoomId || !rooms.some((r) => r.id === selectedPushRoomId)) {
      setSelectedPushRoomId(rooms[0]?.id ?? "");
    }
  }, [rooms, selectedPushRoomId]);

  const targetRoomId = selectedPushRoomId || rooms[0]?.id || "";
  const pushConfigured = Boolean(
    summary?.pwaStatus.push_supported && summary?.pwaStatus.vapid_public_key,
  );
  const packOnboardingEnabled = isW6PackOnboardingEnabled();
  const onboardingHref = packOnboardingEnabled
    ? `${CONSOLE_URL}/onboarding-v2`
    : `${CONSOLE_URL}/onboarding`;
  const onboardingLabel = packOnboardingEnabled ? w6.nav.onboardingV2 : t.onboarding.title;

  useEffect(() => {
    setPushSubs([]);
    if (!orgId || !targetRoomId || !pushConfigured) {
      return;
    }
    let active = true;
    void listPushSubscriptions(orgId, targetRoomId)
      .then((subs) => {
        if (active) setPushSubs(subs.items);
      })
      .catch(() => {
        if (active) setPushSubs([]);
      });
    return () => {
      active = false;
    };
  }, [orgId, pushConfigured, targetRoomId]);

  const isSubscribed = targetRoomId ? pushSubs.length > 0 : Boolean(summary?.pwaStatus.subscribed);

  const quickActions = useMemo(
    () => [
      {
        id: packOnboardingEnabled ? "onboarding-v2" : "onboarding",
        label: onboardingLabel,
        description: packOnboardingEnabled
          ? "4-step starter pack setup & MCP invite"
          : t.onboarding.step1Sub,
        to: onboardingHref,
        icon: Rocket,
      },
      {
        id: "tasks",
        label: t.console.nav.tasks,
        description: "Inspect active tracks, handoffs, and DAGs",
        to: `${CONSOLE_URL}/tasks`,
        icon: LayoutList,
      },
      {
        id: "approvals",
        label: t.console.nav.approvals,
        description: "Review pending human-in-the-loop gates",
        to: `${CONSOLE_URL}/approvals`,
        icon: ZeroTrustHitlIcon,
      },
      {
        id: "collab",
        label: "Collab Studio",
        description: "Docs, threads, artifacts & shares",
        to: `${CONSOLE_URL}/collab`,
        icon: CrdtLiveStageIcon,
      },
      {
        id: "v9-control",
        label: "Zero-Trust & FinOps",
        description: "Passkeys, 4-Tier ABAC simulator, FinOps & OTel flamegraphs",
        to: `${CONSOLE_URL}/v9-control`,
        icon: ShieldCheck,
      },
      {
        id: "design-system",
        label: w6.nav.designSystem,
        description: "Tokens, badges, and motion specimens",
        to: `${CONSOLE_URL}/design-system`,
        icon: Palette,
      },
    ],
    [
      onboardingHref,
      onboardingLabel,
      packOnboardingEnabled,
      t.console.nav.approvals,
      t.console.nav.tasks,
      t.onboarding.step1Sub,
      w6.nav.designSystem,
    ],
  );

  const normalizedQuery = query.trim().toLowerCase();

  const filteredRooms = useMemo(() => {
    if (!normalizedQuery) return rooms;
    return rooms.filter(
      (room) =>
        room.name.toLowerCase().includes(normalizedQuery) ||
        room.id.toLowerCase().includes(normalizedQuery) ||
        room.status.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, rooms]);

  const filteredActions = useMemo(() => {
    if (!normalizedQuery) return quickActions;
    return quickActions.filter(
      (action) =>
        action.label.toLowerCase().includes(normalizedQuery) ||
        action.description.toLowerCase().includes(normalizedQuery),
    );
  }, [normalizedQuery, quickActions]);

  const handleEnablePush = async () => {
    if (!orgId || !targetRoomId) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      const vapidKey = summary?.pwaStatus.vapid_public_key ?? null;
      if (!pushConfigured || !vapidKey) {
        setPushFeedback(
          "Web Push is disabled or VAPID keys are not configured for this workspace.",
        );
        return;
      }

      const hasBrowserPush =
        typeof window !== "undefined" &&
        typeof navigator !== "undefined" &&
        "serviceWorker" in navigator &&
        "PushManager" in window;

      if (!hasBrowserPush) {
        setPushFeedback("Browser Service Worker and PushManager are required to subscribe.");
        return;
      }

      if (typeof Notification !== "undefined" && Notification.permission === "denied") {
        setPushFeedback(
          "Browser notifications are blocked. Allow notifications in site settings and try again.",
        );
        return;
      }

      if (typeof Notification !== "undefined" && Notification.permission === "default") {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          setPushFeedback("Browser notification permission was not granted.");
          return;
        }
      }

      const reg = await registerKumiroServiceWorker();
      if (!reg) {
        setPushFeedback("Service worker registration is unavailable in this browser context.");
        return;
      }
      const activeReg = await resolveReadyServiceWorker(reg);
      const browserSub = await activeReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidKey) as BufferSource,
      });
      const p256dh = arrayBufferToBase64Url(browserSub.getKey("p256dh"));
      const auth = arrayBufferToBase64Url(browserSub.getKey("auth"));
      if (!p256dh || !auth) {
        setPushFeedback("Browser push subscription did not return P-256 ECDH encryption keys.");
        return;
      }

      const res = await subscribe(orgId, targetRoomId, {
        endpoint: browserSub.endpoint,
        keys: { p256dh, auth },
      });
      const createdRecord: PushSubscriptionRecord = res.subscription;
      setPushSubs((prev) => [
        createdRecord,
        ...prev.filter((item) => item.id !== createdRecord.id),
      ]);
      const refreshedPwa = await getPwaStatus(orgId).catch(() => null);
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              pwaStatus: refreshedPwa ?? { ...prev.pwaStatus, subscribed: true },
            }
          : prev,
      );
      setPushFeedback("Push alerts enabled for this workspace.");
      pushToast({ tone: "success", title: "Web Push enabled" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not enable push notifications.";
      setPushFeedback(msg);
    } finally {
      setPushBusy(false);
    }
  };

  const handleDisablePush = async () => {
    if (!orgId || !targetRoomId) return;
    setPushBusy(true);
    setPushFeedback(null);
    try {
      await unsubscribe(orgId, targetRoomId);
      setPushSubs([]);
      const refreshedPwa = await getPwaStatus(orgId).catch(() => null);
      setSummary((prev) =>
        prev
          ? {
              ...prev,
              pwaStatus: refreshedPwa ?? { ...prev.pwaStatus, subscribed: false },
            }
          : prev,
      );
      setPushFeedback("Push alerts disabled.");
      pushToast({ tone: "info", title: "Web Push disabled" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not disable push notifications.";
      setPushFeedback(msg);
    } finally {
      setPushBusy(false);
    }
  };

  const kpis = [
    {
      label: w6.hub.roomsActive,
      value: rooms.length,
      icon: ConvergenceRoomIcon,
      tone: "accent" as const,
      to: rooms[0] ? `${CONSOLE_URL}/rooms/${rooms[0].id}` : onboardingHref,
    },
    {
      label: w6.hub.tasksOpen,
      value: summary?.openTaskCount ?? 0,
      icon: DeterministicLeaseIcon,
      tone: "violet" as const,
      to: `${CONSOLE_URL}/tasks`,
    },
    {
      label: w6.hub.approvalsPending,
      value: summary?.pendingApprovalsCount ?? 0,
      icon: ZeroTrustHitlIcon,
      tone: "warning" as const,
      to: `${CONSOLE_URL}/approvals`,
    },
    {
      label: "Active Agents",
      value: summary?.activeAgentsCount ?? 0,
      icon: OrchestratorNodeIcon,
      tone: "success" as const,
      to: `${CONSOLE_URL}/agents`,
    },
  ];

  return (
    <div
      translate="no"
      className="notranslate min-w-0 max-w-full space-y-6 overflow-x-hidden p-4 sm:p-6"
    >
      {/* Header */}
      <header className="k-mesh-bg flex min-w-0 flex-col justify-between gap-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:flex-row sm:items-center sm:p-6">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--k-accent)]">
            <Compass className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-mono tracking-wider uppercase">
              {activeWorkspace.name}
            </span>
          </div>
          <h1 className="mt-2 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)] break-words">
            {w6.hub.title}
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--k-text-secondary)] break-words">
            {w6.hub.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Link
            to={onboardingHref}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)]"
          >
            <Rocket className="h-4 w-4 text-[var(--k-accent)]" />
            <span>{onboardingLabel}</span>
          </Link>
          <button
            type="button"
            onClick={openNewRoomModal}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
          >
            <Plus className="h-4 w-4" />
            <span>New room</span>
          </button>
        </div>
      </header>

      {/* Inline Global Search */}
      <div className="min-w-0">
        <label htmlFor="hub-global-search" className="sr-only">
          {w6.hub.searchLabel}
        </label>
        <div className="relative">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]"
          />
          <input
            id="hub-global-search"
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={w6.hub.searchLabel}
            aria-label={w6.hub.searchLabel}
            className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 pr-4 pl-10 text-[14px] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] outline-none focus:border-[var(--k-accent)]"
          />
        </div>
      </div>

      {/* KPI Summary Cards */}
      {loading && !summary ? (
        <SkeletonRows rows={3} />
      ) : (
        <section
          aria-label="Workspace KPIs"
          className="grid grid-cols-2 gap-3 sm:gap-3.5 lg:grid-cols-4"
        >
          {kpis.map((kpi) => {
            const Icon = kpi.icon;
            return (
              <Link
                key={kpi.label}
                to={kpi.to}
                className="group flex min-w-0 flex-col justify-between gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] transition-all hover:border-[var(--k-accent-border)]"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                    {kpi.label}
                  </span>
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-accent)] transition-colors group-hover:border-[var(--k-accent-border)] group-hover:bg-[var(--k-accent-soft)]">
                    <Icon size={16} />
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-2">
                  <span className="font-mono text-[26px] font-semibold tracking-tight text-[var(--k-text)] tabular-nums">
                    {kpi.value}
                  </span>
                  <Badge tone={kpi.tone}>Live</Badge>
                </div>
              </Link>
            );
          })}
        </section>
      )}

      {/* Main Content Grid: Rooms + PWA Push + Quick Actions */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ConvergenceRoomIcon size={18} className="text-[var(--k-accent)]" />
              <h2 className="text-[16px] font-semibold tracking-tight text-[var(--k-text)]">
                {w6.hub.roomsActive}
              </h2>
            </div>
            <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
              {filteredRooms.length} shown
            </span>
          </div>

          {rooms.length === 0 && !loading ? (
            <EmptyState
              title={w6.hub.emptyTitle}
              description={w6.hub.emptyBody}
              action={
                <div className="flex flex-wrap justify-center gap-2">
                  <Link
                    to={onboardingHref}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
                  >
                    <Rocket className="h-4 w-4" />
                    <span>{onboardingLabel}</span>
                  </Link>
                  <button
                    type="button"
                    onClick={openNewRoomModal}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)]"
                  >
                    <Plus className="h-4 w-4" />
                    <span>New room</span>
                  </button>
                </div>
              }
            />
          ) : filteredRooms.length === 0 ? (
            <div className="rounded-[16px] border border-dashed border-[var(--k-border-strong)] bg-[var(--k-surface)] p-6 text-center text-[13px] text-[var(--k-text-muted)]">
              No rooms match &quot;{query}&quot;.
            </div>
          ) : (
            <div data-testid="hub-rooms-grid" className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              {filteredRooms.map((room) => (
                <article
                  key={room.id}
                  className="flex min-w-0 flex-col justify-between gap-4 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent-border)] hover:shadow-[var(--k-shadow-card)]"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-2">
                        <ConvergenceRoomIcon
                          size={16}
                          className="shrink-0 text-[var(--k-accent)]"
                        />
                        <span className="truncate font-mono text-[14px] font-semibold text-[var(--k-text)]">
                          #{room.name}
                        </span>
                      </span>
                      <Badge tone={room.status === "active" ? "success" : "neutral"}>
                        {room.status}
                      </Badge>
                    </div>
                    <div className="truncate font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      {room.id}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Link
                      to={`${CONSOLE_URL}/rooms/${room.id}`}
                      className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent-soft)] px-3 py-2 text-[12.5px] font-semibold text-[var(--k-accent)] transition-colors hover:bg-[var(--k-active)]"
                    >
                      <span>Open room</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Link>
                    <Link
                      to={`${CONSOLE_URL}/collab?room=${encodeURIComponent(room.id)}`}
                      className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12.5px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                    >
                      <Layers className="h-3.5 w-3.5" />
                      <span>Collab</span>
                    </Link>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>

        {/* Right Rail: PWA Web Push + Quick Actions */}
        <div className="min-w-0 space-y-4">
          <section
            aria-label={w6.hub.pushTitle}
            className="min-w-0 space-y-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)]"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {isSubscribed ? (
                  <Bell className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                ) : (
                  <BellOff className="h-4 w-4 shrink-0 text-[var(--k-text-muted)]" />
                )}
                <h2 className="truncate text-[14.5px] font-semibold text-[var(--k-text)]">
                  {w6.hub.pushTitle}
                </h2>
              </div>
              <Badge tone={isSubscribed ? "success" : pushConfigured ? "neutral" : "warning"}>
                {isSubscribed ? "Subscribed" : pushConfigured ? "Ready" : "Unavailable"}
              </Badge>
            </div>

            <p className="text-[12.5px] leading-relaxed text-[var(--k-text-muted)]">
              {pushConfigured
                ? "Receive approval and circuit-breaker alerts when rooms need your sign-off."
                : "Web Push flag or VAPID public key is not enabled on this environment yet."}
            </p>

            {rooms.length > 0 && (
              <label className="block space-y-1 text-[11.5px] text-[var(--k-text-secondary)]">
                <span className="font-mono tracking-wider text-[var(--k-text-muted)] uppercase">
                  Target room
                </span>
                <select
                  aria-label="Target room for Web Push"
                  value={targetRoomId}
                  onChange={(e) => setSelectedPushRoomId(e.target.value)}
                  className="min-h-[40px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 font-mono text-[12px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                >
                  {rooms.map((r) => (
                    <option key={r.id} value={r.id}>
                      #{r.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {pushFeedback && (
              <div
                role="status"
                className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[12px] text-[var(--k-text-secondary)]"
              >
                {pushFeedback}
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              {isSubscribed ? (
                <button
                  type="button"
                  disabled={pushBusy || !targetRoomId}
                  onClick={() => void handleDisablePush()}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent-border)] disabled:opacity-50"
                >
                  <BellOff className="h-4 w-4" />
                  <span>{w6.hub.pushDisable}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={pushBusy || !targetRoomId}
                  onClick={() => void handleEnablePush()}
                  className={
                    pushConfigured
                      ? "inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                      : "inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)] disabled:opacity-50"
                  }
                >
                  <Bell className="h-4 w-4" />
                  <span>{w6.hub.pushEnable}</span>
                </button>
              )}
            </div>
          </section>

          <section
            aria-label="Quick actions"
            className="min-w-0 space-y-2.5 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)]"
          >
            <h2 className="text-[14.5px] font-semibold text-[var(--k-text)]">Quick actions</h2>
            <div className="space-y-2">
              {filteredActions.map((action) => {
                const Icon = action.icon;
                return (
                  <Link
                    key={action.id}
                    to={action.to}
                    className="flex min-h-[44px] min-w-0 items-center gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/75 p-3 transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-surface)]"
                  >
                    <Icon className="h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-semibold text-[var(--k-text)]">
                        {action.label}
                      </div>
                      <div className="truncate text-[12px] text-[var(--k-text-muted)]">
                        {action.description}
                      </div>
                    </div>
                  </Link>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

export default W6WorkspaceHubPage;
