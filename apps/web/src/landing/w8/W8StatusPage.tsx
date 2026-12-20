import {
  Activity,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  HelpCircle,
  RefreshCw,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { BRAND_URLS } from "../../shared/constants";
import { useI18n } from "../../shared/i18n";
import { MerkleAuditIcon } from "../../shared/kumiro-icons";
import { Badge } from "../../shared/ui";
import { getW8Copy, type StatusComponentState, type StatusIncidentState } from "./w8-copy";

export interface PublicStatusComponent {
  id: string;
  name: string;
  description: string;
  status: StatusComponentState;
}

export interface PublicStatusIncident {
  id: string;
  title: string;
  status: StatusIncidentState;
  summary: string;
  updatedAt?: string;
}

const STATE_SEVERITY_RANK: Record<StatusComponentState, number> = {
  unknown: -1,
  operational: 0,
  maintenance: 1,
  degraded: 2,
  partial_outage: 3,
  major_outage: 4,
};

export function normalizeState(raw: unknown): StatusComponentState {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "operational" || val === "ok" || val === "healthy" || val === "up") {
    return "operational";
  }
  if (val === "maintenance" || val === "scheduled_maintenance") {
    return "maintenance";
  }
  if (val === "degraded" || val === "warning") {
    return "degraded";
  }
  if (val === "partial_outage") {
    return "partial_outage";
  }
  if (val === "major_outage" || val === "outage" || val === "down" || val === "critical") {
    return "major_outage";
  }
  return "unknown";
}

export function normalizeIncidentState(
  raw: unknown,
  fallback: StatusIncidentState = "investigating",
): StatusIncidentState {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "resolved" || val === "completed" || val === "fixed") {
    return "resolved";
  }
  if (val === "monitoring") {
    return "monitoring";
  }
  if (val === "identified") {
    return "identified";
  }
  if (val === "investigating") {
    return "investigating";
  }
  return fallback;
}

export function toneForState(
  state: StatusComponentState,
): "success" | "violet" | "warning" | "danger" | "neutral" {
  switch (state) {
    case "operational":
      return "success";
    case "maintenance":
      return "violet";
    case "degraded":
    case "partial_outage":
      return "warning";
    case "major_outage":
      return "danger";
    default:
      return "neutral";
  }
}

function deriveOverallStatus(
  rawOverall: unknown,
  components: PublicStatusComponent[],
  incidents: PublicStatusIncident[],
): StatusComponentState {
  const explicit = normalizeState(rawOverall);
  if (explicit !== "unknown") {
    return explicit;
  }
  let worst: StatusComponentState = "operational";
  for (const comp of components) {
    if (STATE_SEVERITY_RANK[comp.status] > STATE_SEVERITY_RANK[worst]) {
      worst = comp.status;
    }
  }
  if (worst === "operational" && incidents.some((inc) => inc.status !== "resolved")) {
    return "degraded";
  }
  return worst;
}

function StateIcon({ state }: { state: StatusComponentState }) {
  if (state === "operational") {
    return <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--k-success)]" aria-hidden="true" />;
  }
  if (state === "maintenance") {
    return <Activity className="h-4 w-4 shrink-0 text-[var(--k-violet)]" aria-hidden="true" />;
  }
  if (state === "degraded") {
    return <AlertCircle className="h-4 w-4 shrink-0 text-[var(--k-warning)]" aria-hidden="true" />;
  }
  if (state === "partial_outage") {
    return (
      <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--k-warning)]" aria-hidden="true" />
    );
  }
  if (state === "major_outage") {
    return <XCircle className="h-4 w-4 shrink-0 text-[var(--k-danger)]" aria-hidden="true" />;
  }
  return <HelpCircle className="h-4 w-4 shrink-0 text-[var(--k-text-muted)]" aria-hidden="true" />;
}

function stateAccentColorClass(state: StatusComponentState): string {
  switch (state) {
    case "operational":
      return "bg-[var(--k-success)]";
    case "maintenance":
      return "bg-[var(--k-violet)]";
    case "degraded":
    case "partial_outage":
      return "bg-[var(--k-warning)]";
    case "major_outage":
      return "bg-[var(--k-danger)]";
    default:
      return "bg-[var(--k-border-strong)]";
  }
}

function stateTextColorClass(state: StatusComponentState): string {
  switch (state) {
    case "operational":
      return "text-[var(--k-success)]";
    case "maintenance":
      return "text-[var(--k-violet)]";
    case "degraded":
    case "partial_outage":
      return "text-[var(--k-warning)]";
    case "major_outage":
      return "text-[var(--k-danger)]";
    default:
      return "text-[var(--k-text-muted)]";
  }
}

function stateSoftBgClass(state: StatusComponentState): string {
  switch (state) {
    case "operational":
      return "bg-[var(--k-success-soft)] border-[var(--k-success-border)]";
    case "maintenance":
      return "bg-[var(--k-violet-soft)] border-[var(--k-violet-border)]";
    case "degraded":
    case "partial_outage":
      return "bg-[var(--k-warning-soft)] border-[var(--k-warning-border)]";
    case "major_outage":
      return "bg-[var(--k-danger-soft)] border-[var(--k-danger-border)]";
    default:
      return "bg-[var(--k-bg-elevated)] border-[var(--k-border)]";
  }
}

/**
 * Optical 6-segment state indicator bar reflecting ONLY the component's
 * current reported state (never extrapolated historical uptime or SLA claims).
 */
function ComponentStateBar({ state }: { state: StatusComponentState }) {
  const filledCount =
    state === "operational" || state === "maintenance"
      ? 6
      : state === "degraded"
        ? 4
        : state === "partial_outage"
          ? 3
          : state === "major_outage"
            ? 1
            : 0;
  const fillClass = stateAccentColorClass(state);

  return (
    <div aria-hidden="true" className="grid grid-cols-6 gap-1.5">
      {Array.from({ length: 6 }).map((_, idx) => (
        <span
          key={idx}
          className={`h-1.5 rounded-full transition-colors ${
            idx < filledCount ? fillClass : "bg-[var(--k-bg-tonal)]"
          }`}
        />
      ))}
    </div>
  );
}

export function W8StatusPage() {
  const { locale } = useI18n();
  const copy = getW8Copy(locale).status;

  const [overallStatus, setOverallStatus] = useState<StatusComponentState>("unknown");
  const [components, setComponents] = useState<PublicStatusComponent[]>(copy.fallbackComponents);
  const [incidents, setIncidents] = useState<PublicStatusIncident[]>([]);
  const [isLive, setIsLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [lastChecked, setLastChecked] = useState<string | null>(null);

  useEffect(() => {
    if (!isLive) {
      setComponents(copy.fallbackComponents);
      setOverallStatus("unknown");
    }
  }, [copy.fallbackComponents, isLive]);

  const loadStatus = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        const res = await fetch(`${BRAND_URLS.API_URL}/v1/status/public`, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal,
        });
        if (!res.ok) {
          setIsLive(false);
          setOverallStatus("unknown");
          setComponents(copy.fallbackComponents);
          setIncidents([]);
          return;
        }
        const raw = (await res.json()) as {
          overall_status?: string;
          components?: Array<{
            id?: string;
            slug?: string;
            key?: string;
            name?: string;
            name_en?: string;
            name_vi?: string;
            name_ja?: string;
            description?: string;
            status?: string;
          }>;
          incidents?: Array<{
            id?: string;
            title?: string;
            status?: string;
            summary?: string;
            message?: string;
            updated_at?: string;
          }>;
          active_incidents?: Array<{
            id?: string;
            title?: string;
            status?: string;
            severity?: string;
            updated_at?: string;
            updates?: Array<{ message?: string }>;
          }>;
          recent_incidents?: Array<{
            id?: string;
            title?: string;
            status?: string;
            severity?: string;
            updated_at?: string;
            updates?: Array<{ message?: string }>;
          }>;
          updated_at?: string;
          checked_at?: string;
          last_health_check_at?: string;
        };

        const pickName = (c: NonNullable<typeof raw.components>[number], idx: number) => {
          if (locale === "vi" && c.name_vi) return c.name_vi;
          if (locale === "ja" && c.name_ja) return c.name_ja;
          return c.name_en ?? c.name ?? c.slug ?? c.id ?? `Component ${idx + 1}`;
        };

        const nextComponents: PublicStatusComponent[] =
          Array.isArray(raw.components) && raw.components.length > 0
            ? raw.components.map((c, idx) => ({
                id: c.slug ?? c.id ?? c.key ?? `comp-${idx}`,
                name: pickName(c, idx),
                description: c.description ?? "",
                status: normalizeState(c.status),
              }))
            : copy.fallbackComponents.map((c) => ({ ...c, status: "operational" }));

        type RawIncidentEntry = {
          rawInc: {
            id?: string;
            title?: string;
            status?: string;
            summary?: string;
            message?: string;
            updated_at?: string;
            updates?: Array<{ message?: string }>;
          };
          fallbackStatus: StatusIncidentState;
        };

        const combinedIncidents: RawIncidentEntry[] = [
          ...(Array.isArray(raw.incidents)
            ? raw.incidents.map((rawInc) => ({
                rawInc,
                fallbackStatus: "investigating" as const,
              }))
            : []),
          ...(Array.isArray(raw.active_incidents)
            ? raw.active_incidents.map((rawInc) => ({
                rawInc,
                fallbackStatus: "investigating" as const,
              }))
            : []),
          ...(Array.isArray(raw.recent_incidents)
            ? raw.recent_incidents.map((rawInc) => ({
                rawInc,
                fallbackStatus: "resolved" as const,
              }))
            : []),
        ];

        const seenInc = new Set<string>();
        const nextIncidents: PublicStatusIncident[] = [];
        for (let idx = 0; idx < combinedIncidents.length; idx += 1) {
          const entry = combinedIncidents[idx];
          if (!entry) continue;
          const { rawInc, fallbackStatus } = entry;
          const id = rawInc.id ?? `inc-${idx}`;
          if (seenInc.has(id)) continue;
          seenInc.add(id);
          const latestUpdate =
            Array.isArray(rawInc.updates) && rawInc.updates.length > 0
              ? rawInc.updates[rawInc.updates.length - 1]?.message
              : undefined;
          nextIncidents.push({
            id,
            title: rawInc.title ?? "Service Incident",
            status: normalizeIncidentState(rawInc.status, fallbackStatus),
            summary: rawInc.summary ?? rawInc.message ?? latestUpdate ?? "",
            updatedAt: rawInc.updated_at,
          });
        }

        setComponents(nextComponents);
        setIncidents(nextIncidents);
        setOverallStatus(deriveOverallStatus(raw.overall_status, nextComponents, nextIncidents));
        setIsLive(true);
        setLastChecked(
          raw.last_health_check_at ?? raw.updated_at ?? raw.checked_at ?? new Date().toISOString(),
        );
      } catch {
        setIsLive(false);
        setOverallStatus("unknown");
        setComponents(copy.fallbackComponents);
        setIncidents([]);
      } finally {
        setLoading(false);
      }
    },
    [copy.fallbackComponents, locale],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadStatus(controller.signal);
    return () => controller.abort();
  }, [loadStatus]);

  const activeIncidents = useMemo(
    () => incidents.filter((inc) => inc.status !== "resolved"),
    [incidents],
  );
  const resolvedIncidents = useMemo(
    () => incidents.filter((inc) => inc.status === "resolved"),
    [incidents],
  );

  return (
    <div className="overflow-x-clip">
      {/* Optical Telemetry Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[980px] px-4 py-12 sm:px-6 lg:py-16">
          <header className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Badge tone={isLive ? "success" : "neutral"}>
                <Activity className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{copy.eyebrow}</span>
              </Badge>
              <button
                type="button"
                onClick={() => void loadStatus()}
                disabled={loading}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent-border)] disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-4 w-4 text-[var(--k-accent)] ${loading ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>{loading ? copy.refreshingLabel : copy.refreshLabel}</span>
              </button>
            </div>

            <div>
              <h1 className="text-[32px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[44px]">
                <span translate="no" className="notranslate">
                  Kumiro
                </span>{" "}
                {copy.title.replace(/^Kumiro\s*/i, "")}
              </h1>
              <p className="mt-2.5 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
                {copy.subtitle}
              </p>
            </div>

            {/* Prominent Overall Health Banner with Live Pulse Ring */}
            <div
              data-testid="w8-overall-status"
              className="k-specular-card overflow-hidden rounded-[22px]"
            >
              <div
                aria-hidden="true"
                className={`h-1.5 w-full ${stateAccentColorClass(overallStatus)}`}
              />
              <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-5 sm:px-6">
                <div className="flex min-w-0 items-center gap-3.5">
                  <span
                    aria-hidden="true"
                    className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border ${stateSoftBgClass(overallStatus)} ${stateTextColorClass(overallStatus)}`}
                  >
                    <span className={isLive ? "k-status-pulse" : "inline-flex items-center"}>
                      <StateIcon state={overallStatus} />
                    </span>
                  </span>
                  <div className="min-w-0">
                    <div className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--k-text)] sm:text-[19px]">
                      {copy.overallStatusLabels[overallStatus]}
                    </div>
                    <div className="mt-0.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      {components.length} {copy.componentsTitle}
                    </div>
                  </div>
                </div>
                <Badge tone={toneForState(overallStatus)}>{copy.statusLabels[overallStatus]}</Badge>
              </div>
            </div>

            {/* Clean Source / Timestamp Telemetry Strip */}
            <div
              data-testid="w8-status-source"
              className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-3 text-[13px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]"
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <Badge tone={isLive ? "accent" : "neutral"}>
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ${
                      isLive ? "bg-[var(--k-success)]" : "bg-[var(--k-border-strong)]"
                    }`}
                  />
                  <span>{isLive ? copy.sourceLiveLabel : copy.sourceFallbackLabel}</span>
                </Badge>
              </div>
              {lastChecked && (
                <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                  {copy.lastCheckedLabel}:{" "}
                  {Number.isNaN(Date.parse(lastChecked))
                    ? lastChecked
                    : `${new Date(lastChecked).toISOString().slice(0, 16).replace("T", " ")} UTC`}
                </span>
              )}
            </div>
          </header>
        </div>
      </section>

      <div className="mx-auto max-w-[980px] px-4 py-10 sm:px-6 lg:py-14">
        {/* 2-Column Component Telemetry Cards */}
        <section aria-labelledby="w8-status-components" className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h2
              id="w8-status-components"
              className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
            >
              {copy.componentsTitle}
            </h2>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {components.map((comp) => (
              <div
                key={comp.id}
                data-testid={`status-component-${comp.id}`}
                className="k-specular-card flex min-w-0 flex-col justify-between gap-4 rounded-2xl p-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[15.5px] font-semibold text-[var(--k-text)]">
                      {comp.name}
                    </div>
                    {comp.description && (
                      <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                        {comp.description}
                      </p>
                    )}
                  </div>
                  <span
                    aria-hidden="true"
                    className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border ${stateSoftBgClass(comp.status)}`}
                  >
                    <StateIcon state={comp.status} />
                  </span>
                </div>

                <div className="space-y-2.5 border-t border-[var(--k-border-subtle)] pt-3.5">
                  <ComponentStateBar state={comp.status} />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge tone={toneForState(comp.status)}>{copy.statusLabels[comp.status]}</Badge>
                    <span
                      translate="no"
                      className="notranslate font-mono text-[11px] text-[var(--k-text-muted)]"
                    >
                      {comp.id}
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Active Incidents */}
        <section
          aria-labelledby="w8-status-incidents"
          data-testid="w8-active-incidents"
          className="mt-12 space-y-4"
        >
          <h2
            id="w8-status-incidents"
            className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
          >
            {copy.incidentsTitle}
          </h2>
          {activeIncidents.length === 0 ? (
            <div className="k-specular-card flex items-start gap-3.5 rounded-2xl p-5">
              <span
                aria-hidden="true"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
              >
                <CheckCircle2 className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-[15px] font-semibold text-[var(--k-text)]">
                  {copy.noIncidentsTitle}
                </div>
                <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  {copy.noIncidentsBody}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {activeIncidents.map((inc) => (
                <article
                  key={inc.id}
                  data-testid={`status-incident-${inc.id}`}
                  className="rounded-2xl border border-[var(--k-warning-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15.5px] font-semibold text-[var(--k-text)]">
                      {inc.title}
                    </h3>
                    <Badge tone="warning">{copy.incidentStatusLabels[inc.status]}</Badge>
                  </div>
                  {inc.summary && (
                    <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      {inc.summary}
                    </p>
                  )}
                  {inc.updatedAt && (
                    <div className="mt-3 border-t border-[var(--k-border-subtle)] pt-2.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      {inc.updatedAt}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>

        {/* Resolved Incidents */}
        {resolvedIncidents.length > 0 && (
          <section
            aria-labelledby="w8-status-resolved-incidents"
            data-testid="w8-resolved-incidents"
            className="mt-12 space-y-4"
          >
            <h2
              id="w8-status-resolved-incidents"
              className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
            >
              {copy.resolvedIncidentsTitle}
            </h2>
            <div className="space-y-3">
              {resolvedIncidents.map((inc) => (
                <article
                  key={inc.id}
                  data-testid={`status-incident-${inc.id}`}
                  className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15.5px] font-semibold text-[var(--k-text)]">
                      {inc.title}
                    </h3>
                    <Badge tone="success">{copy.incidentStatusLabels.resolved}</Badge>
                  </div>
                  {inc.summary && (
                    <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      {inc.summary}
                    </p>
                  )}
                  {inc.updatedAt && (
                    <div className="mt-3 border-t border-[var(--k-border-subtle)] pt-2.5 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      {inc.updatedAt}
                    </div>
                  )}
                </article>
              ))}
            </div>
          </section>
        )}

        {/* Transparent Disclaimer Footer */}
        <footer className="mt-12 flex items-start gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 sm:p-5">
          <MerkleAuditIcon size={18} className="mt-0.5 text-[var(--k-accent)]" />
          <p className="m-0 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
            {copy.disclaimer}
          </p>
        </footer>
      </div>
    </div>
  );
}

export default W8StatusPage;
