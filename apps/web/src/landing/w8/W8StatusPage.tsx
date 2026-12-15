import { Activity, AlertCircle, CheckCircle2, HelpCircle, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { BRAND_URLS } from "../../shared/constants";
import { useI18n } from "../../shared/i18n";
import { Badge } from "../../shared/ui";
import { useLandingSeo } from "../seo";
import { getW8Copy, type StatusComponentState } from "./w8-copy";

export interface PublicStatusComponent {
  id: string;
  name: string;
  description: string;
  status: StatusComponentState;
}

export interface PublicStatusIncident {
  id: string;
  title: string;
  status: string;
  summary: string;
  updatedAt?: string;
}

function normalizeState(raw: unknown): StatusComponentState {
  const val = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (val === "operational" || val === "ok" || val === "healthy" || val === "up") {
    return "operational";
  }
  if (
    val === "degraded" ||
    val === "partial_outage" ||
    val === "maintenance" ||
    val === "warning"
  ) {
    return "degraded";
  }
  if (val === "outage" || val === "major_outage" || val === "down" || val === "critical") {
    return "outage";
  }
  return "unknown";
}

function toneForState(state: StatusComponentState): "success" | "warning" | "danger" | "neutral" {
  switch (state) {
    case "operational":
      return "success";
    case "degraded":
      return "warning";
    case "outage":
      return "danger";
    default:
      return "neutral";
  }
}

function StateIcon({ state }: { state: StatusComponentState }) {
  if (state === "operational") {
    return <CheckCircle2 className="h-4 w-4 text-[var(--k-success)]" aria-hidden="true" />;
  }
  if (state === "degraded" || state === "outage") {
    return <AlertCircle className="h-4 w-4 text-[var(--k-warning)]" aria-hidden="true" />;
  }
  return <HelpCircle className="h-4 w-4 text-[var(--k-text-muted)]" aria-hidden="true" />;
}

export function W8StatusPage() {
  const { locale } = useI18n();
  const copy = getW8Copy(locale).status;

  useLandingSeo({ pathname: "/status", lang: locale });

  const [components, setComponents] = useState<PublicStatusComponent[]>(copy.fallbackComponents);
  const [incidents, setIncidents] = useState<PublicStatusIncident[]>([]);
  const [isLive, setIsLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [lastChecked, setLastChecked] = useState<string | null>(null);

  useEffect(() => {
    if (!isLive) {
      setComponents(copy.fallbackComponents);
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
          setComponents(copy.fallbackComponents);
          setIncidents([]);
          return;
        }
        const raw = (await res.json()) as {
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

        const combinedIncidents = [
          ...(Array.isArray(raw.incidents) ? raw.incidents : []),
          ...(Array.isArray(raw.active_incidents) ? raw.active_incidents : []),
          ...(Array.isArray(raw.recent_incidents) ? raw.recent_incidents : []),
        ];

        const seenInc = new Set<string>();
        const nextIncidents: PublicStatusIncident[] = [];
        for (let idx = 0; idx < combinedIncidents.length; idx += 1) {
          const inc = combinedIncidents[idx] as {
            id?: string;
            title?: string;
            status?: string;
            summary?: string;
            message?: string;
            updated_at?: string;
            updates?: Array<{ message?: string }>;
          };
          const id = inc.id ?? `inc-${idx}`;
          if (seenInc.has(id)) continue;
          seenInc.add(id);
          const latestUpdate =
            Array.isArray(inc.updates) && inc.updates.length > 0
              ? inc.updates[inc.updates.length - 1]?.message
              : undefined;
          nextIncidents.push({
            id,
            title: inc.title ?? "Service Incident",
            status: inc.status ?? "investigating",
            summary: inc.summary ?? inc.message ?? latestUpdate ?? "",
            updatedAt: inc.updated_at,
          });
        }

        setComponents(nextComponents);
        setIncidents(nextIncidents);
        setIsLive(true);
        setLastChecked(
          raw.last_health_check_at ?? raw.updated_at ?? raw.checked_at ?? new Date().toISOString(),
        );
      } catch {
        setIsLive(false);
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

  return (
    <div className="overflow-x-clip">
      <div className="mx-auto max-w-[960px] px-4 py-12 sm:px-6 lg:py-20">
        <header className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Badge tone={isLive ? "success" : "neutral"}>
              <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{copy.eyebrow}</span>
            </Badge>
            <button
              type="button"
              onClick={() => void loadStatus()}
              disabled={loading}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] disabled:opacity-60"
            >
              <RefreshCw
                className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>{loading ? copy.refreshingLabel : copy.refreshLabel}</span>
            </button>
          </div>

          <h1 className="text-[32px] leading-[1.12] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[42px]">
            <span translate="no" className="notranslate">
              Kumiro
            </span>{" "}
            {copy.title.replace(/^Kumiro\s*/i, "")}
          </h1>
          <p className="max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
            {copy.subtitle}
          </p>

          <div
            data-testid="w8-status-source"
            className="flex flex-wrap items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-3 text-[13px] text-[var(--k-text-secondary)]"
          >
            <Badge tone={isLive ? "accent" : "neutral"}>
              {isLive ? copy.sourceLiveLabel : copy.sourceFallbackLabel}
            </Badge>
            {lastChecked && (
              <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                {copy.lastCheckedLabel}: {lastChecked}
              </span>
            )}
          </div>
        </header>

        <section aria-labelledby="w8-status-components" className="mt-10 space-y-4">
          <h2
            id="w8-status-components"
            className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
          >
            {copy.componentsTitle}
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {components.map((comp) => (
              <div
                key={comp.id}
                data-testid={`status-component-${comp.id}`}
                className="flex min-w-0 flex-col justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-[var(--k-text)]">
                      {comp.name}
                    </div>
                    {comp.description && (
                      <p className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                        {comp.description}
                      </p>
                    )}
                  </div>
                  <StateIcon state={comp.status} />
                </div>
                <div>
                  <Badge tone={toneForState(comp.status)}>{copy.statusLabels[comp.status]}</Badge>
                </div>
              </div>
            ))}
          </div>
        </section>

        <section aria-labelledby="w8-status-incidents" className="mt-10 space-y-4">
          <h2
            id="w8-status-incidents"
            className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]"
          >
            {copy.incidentsTitle}
          </h2>
          {incidents.length === 0 ? (
            <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5">
              <div className="text-[14.5px] font-semibold text-[var(--k-text)]">
                {copy.noIncidentsTitle}
              </div>
              <p className="mt-1 text-[13.5px] text-[var(--k-text-muted)]">
                {copy.noIncidentsBody}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {incidents.map((inc) => (
                <article
                  key={inc.id}
                  className="rounded-2xl border border-[#fbbf2444] bg-[var(--k-surface)] p-5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15.5px] font-semibold text-[var(--k-text)]">
                      {inc.title}
                    </h3>
                    <Badge tone="warning">{inc.status}</Badge>
                  </div>
                  {inc.summary && (
                    <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      {inc.summary}
                    </p>
                  )}
                  {inc.updatedAt && (
                    <div className="mt-2 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                      {inc.updatedAt}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>

        <p className="mt-10 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
          {copy.disclaimer}
        </p>
      </div>
    </div>
  );
}

export default W8StatusPage;
