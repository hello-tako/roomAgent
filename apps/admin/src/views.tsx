import {
  Activity,
  ArrowRight,
  BellRing,
  Building2,
  Check,
  ChevronRight,
  CircleDot,
  ClipboardList,
  Download,
  Flag,
  Gauge,
  Github,
  Inbox,
  Radio,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError, bool, humanize, isRow, overviewData, str, type Row } from "./api";
import type { Section } from "./model";
export type Mutation = {
  label: string;
  route: string;
  target: string;
  body: Record<string, unknown>;
};
export type Actions = {
  navigate: (path: string) => void;
  mutate: (change: Mutation) => void;
  exportCsv: () => void;
};
const metricIcons = [Building2, Activity, Radio, CircleDot] as const;
const number = (n: number) => n.toLocaleString("en-US");
export function InternalLink({
  to,
  navigate,
  children,
  className,
}: {
  to: string;
  navigate: Actions["navigate"];
  children: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
          e.preventDefault();
          navigate(to);
        }
      }}
    >
      {children}
    </a>
  );
}
export function Overview({
  data,
  navigate,
  revoke,
}: {
  data: ReturnType<typeof overviewData>;
  navigate: Actions["navigate"];
  revoke?: () => void;
}) {
  const total = data.states.reduce((n, v) => n + v.count, 0);
  const cards = [
    ["Organizations", data.orgs, "Across the platform"],
    ["Rooms", data.rooms, "Managed workspaces"],
    ["Agents online", data.agents, "Available now"],
    ["Errors · 24h", data.errors, "Recorded events"],
  ] as const;
  return (
    <>
      <div className="metrics">
        {cards.map(([label, n, caption], i) => {
          const Icon = metricIcons[i]!;
          return (
            <article className="panel metric" key={label}>
              <div className="metricTop">
                <span>{label}</span>
                <Icon size={17} aria-hidden="true" />
              </div>
              <strong>{number(n)}</strong>
              <small>{caption}</small>
            </article>
          );
        })}
      </div>
      <div className="overviewGrid">
        <section className="panel workload">
          <div className="panelHead">
            <div>
              <p className="eyebrow">WORK DISTRIBUTION</p>
              <h2>Task states</h2>
            </div>
            <span className="softpill">{number(total)} total</span>
          </div>
          {data.states.length ? (
            <ul className="stateList">
              {data.states.map(({ name, count }) => (
                <li key={name}>
                  <div>
                    <span>{humanize(name)}</span>
                    <strong>{number(count)}</strong>
                  </div>
                  <progress
                    aria-label={humanize(name) + " share of all tasks"}
                    value={count}
                    max={total || 1}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="emptyText">No task states have been recorded.</p>
          )}
          <InternalLink to="/tasks" navigate={navigate} className="textLink">
            Inspect task exceptions <ArrowRight size={15} />
          </InternalLink>
        </section>
        <section className="panel queues">
          <div className="panelHead">
            <div>
              <p className="eyebrow">QUICK LINKS</p>
              <h2>Operations desk</h2>
            </div>
          </div>
          {[
            {
              to: "/leases",
              tag: "Lease expiry",
              copy: "Review time-sensitive leases",
              icon: Activity,
            },
            {
              to: "/waitlist",
              tag: "Access requests",
              copy: "Approve or reject requests",
              icon: Inbox,
            },
            {
              to: "/github",
              tag: "GitHub connections",
              copy: "Inspect webhook deliveries",
              icon: Github,
            },
            { to: "/audit", tag: "Audit log", copy: "Trace platform changes", icon: ClipboardList },
          ].map((x) => (
            <InternalLink to={x.to} navigate={navigate} key={x.to} className="quick">
              <span className="quickIcon">
                <x.icon size={17} />
              </span>
              <span>
                <b>{x.tag}</b>
                <small>{x.copy}</small>
              </span>
              <ChevronRight size={14} />
            </InternalLink>
          ))}
        </section>
      </div>
      <W1PlatformOps revoke={revoke} />
    </>
  );
}

export type AdminPanelClient = {
  get: (route: string, signal?: AbortSignal) => Promise<unknown>;
  change: (route: string, body: Record<string, unknown>, key: string) => Promise<unknown>;
  remove?: (route: string, key: string) => Promise<unknown>;
};

export type TelemetryMetricRow = {
  route_group: string;
  request_count: number;
  error_5xx_count: number;
  do_busy_count: number;
  queue_depth: number;
  max_latency_ms: number;
  p95_latency_ms: number | null;
};

export type AlertWebhookRow = {
  id: string;
  name: string;
  min_5xx_per_min: number;
  min_p95_ms: number;
  enabled: boolean;
  last_fired_at: string;
};

export type TelemetrySnapshot = {
  total_requests: number;
  error_5xx_count: number;
  do_busy_count: number;
  max_latency_ms: number;
  p95_latency_ms: number | null;
  metrics: TelemetryMetricRow[];
  webhooks: AlertWebhookRow[];
};

export type RateLimitPolicyRow = {
  id: string;
  scope_type: string;
  scope_id: string;
  rpm_limit: number;
  burst_limit: number;
  blocked_until: string;
};

export type RateLimitEventRow = {
  window_key: string;
  scope_type: string;
  scope_id: string;
  hits: number;
  blocked_hits: number;
  updated_at: string;
};

export type RateLimitsSnapshot = {
  policies: RateLimitPolicyRow[];
  events: RateLimitEventRow[];
};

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

export function normalizeTelemetry(raw: unknown, extraWebhooks?: unknown): TelemetrySnapshot {
  const root = isRow(raw) ? raw : {};
  const metricsRaw = rowListProp(root, ["metrics", "buckets", "routes", "route_groups", "items"]);
  const webhooksRaw = rowListProp(root, ["webhooks"]).length
    ? rowListProp(root, ["webhooks"])
    : isRow(extraWebhooks)
      ? rowListProp(extraWebhooks, ["webhooks", "items"])
      : [];
  const grouped = new Map<string, TelemetryMetricRow>();
  for (const r of metricsRaw) {
    const group = str(r, "route_group") || "unknown";
    const requestCount = numOr(r.request_count);
    const error5xxCount = numOr(r.error_5xx_count);
    const doBusyCount = numOr(r.do_busy_count);
    const queueDepth = numOr(r.queue_depth);
    const maxLatencyMs = numOr(r.max_latency_ms);
    const p95LatencyMs =
      typeof r.p95_latency_ms === "number" && Number.isFinite(r.p95_latency_ms)
        ? r.p95_latency_ms
        : null;
    const existing = grouped.get(group);
    if (!existing) {
      grouped.set(group, {
        route_group: group,
        request_count: requestCount,
        error_5xx_count: error5xxCount,
        do_busy_count: doBusyCount,
        queue_depth: queueDepth,
        max_latency_ms: maxLatencyMs,
        p95_latency_ms: p95LatencyMs,
      });
    } else {
      existing.request_count += requestCount;
      existing.error_5xx_count += error5xxCount;
      existing.do_busy_count += doBusyCount;
      existing.queue_depth = Math.max(existing.queue_depth, queueDepth);
      existing.max_latency_ms = Math.max(existing.max_latency_ms, maxLatencyMs);
      if (p95LatencyMs !== null) {
        existing.p95_latency_ms =
          existing.p95_latency_ms === null
            ? p95LatencyMs
            : Math.max(existing.p95_latency_ms, p95LatencyMs);
      }
    }
  }
  const metrics: TelemetryMetricRow[] = Array.from(grouped.values());
  const webhooks: AlertWebhookRow[] = webhooksRaw.map((r) => ({
    id: str(r, "id"),
    name: str(r, "name") || "Webhook",
    min_5xx_per_min: numOr(r.min_5xx_per_min, 5),
    min_p95_ms: numOr(r.min_p95_ms, 1000),
    enabled: bool(r.enabled) ?? true,
    last_fired_at: str(r, "last_fired_at"),
  }));
  const summary = isRow(root.summary) ? root.summary : {};
  const rawP95 = summary.p95_latency_ms ?? root.p95_latency_ms;
  return {
    total_requests:
      typeof root.total_requests === "number"
        ? root.total_requests
        : typeof summary.total_requests === "number"
          ? summary.total_requests
          : metrics.reduce((acc, m) => acc + m.request_count, 0),
    error_5xx_count:
      typeof root.errors_5xx === "number"
        ? root.errors_5xx
        : typeof summary.error_5xx_count === "number"
          ? summary.error_5xx_count
          : metrics.reduce((acc, m) => acc + m.error_5xx_count, 0),
    do_busy_count:
      typeof root.do_busy === "number"
        ? root.do_busy
        : typeof summary.do_busy_count === "number"
          ? summary.do_busy_count
          : metrics.reduce((acc, m) => acc + m.do_busy_count, 0),
    max_latency_ms:
      typeof root.max_latency_ms === "number"
        ? root.max_latency_ms
        : typeof summary.max_latency_ms === "number"
          ? summary.max_latency_ms
          : metrics.reduce((acc, m) => Math.max(acc, m.max_latency_ms), 0),
    p95_latency_ms: typeof rawP95 === "number" && Number.isFinite(rawP95) ? rawP95 : null,
    metrics,
    webhooks,
  };
}

export function normalizeRateLimits(raw: unknown): RateLimitsSnapshot {
  const root = isRow(raw) ? raw : {};
  const policiesRaw = rowListProp(root, ["policies", "items"]);
  const eventsRaw = rowListProp(root, ["events", "recent_429"]);
  return {
    policies: policiesRaw.map((r) => ({
      id: str(r, "id"),
      scope_type: str(r, "scope_type") || "org",
      scope_id: str(r, "scope_id"),
      rpm_limit: numOr(r.rpm_limit, 120),
      burst_limit: numOr(r.burst_limit, 30),
      blocked_until: str(r, "blocked_until"),
    })),
    events: eventsRaw.map((r) => ({
      window_key: str(r, "window_key"),
      scope_type: str(r, "scope_type") || "ip",
      scope_id: str(r, "scope_id"),
      hits: numOr(r.hits),
      blocked_hits: numOr(r.blocked_hits),
      updated_at: str(r, "updated_at"),
    })),
  };
}

type PanelState<T> =
  | { kind: "loading" }
  | { kind: "disabled" }
  | { kind: "denied"; status?: number }
  | { kind: "unavailable" }
  | { kind: "ready"; data: T };

function extractSigningSecret(raw: unknown): string {
  if (!isRow(raw)) return "";
  const direct = str(raw, "signing_secret");
  if (direct) return direct;
  if (isRow(raw.webhook)) {
    const nested = str(raw.webhook, "signing_secret");
    if (nested) return nested;
  }
  if (isRow(raw.item)) {
    const nested = str(raw.item, "signing_secret");
    if (nested) return nested;
  }
  return "";
}

const selectStyle = {
  minWidth: 0,
  width: "100%",
  border: "1px solid var(--k-border-strong)",
  borderRadius: "6px",
  padding: "6px",
  background: "var(--canvas)",
  font: "inherit",
  color: "inherit",
} as const;

export function TelemetryPanel({
  state,
  onAddWebhook,
  onDeleteWebhook,
  signingSecret = "",
  busy = false,
  notice = "",
}: {
  state: PanelState<TelemetrySnapshot>;
  onAddWebhook?: (input: {
    name: string;
    url: string;
    min_5xx_per_min: number;
    min_p95_ms: number;
  }) => void | Promise<boolean | Row | void>;
  onDeleteWebhook?: (id: string) => void | Promise<boolean | void>;
  signingSecret?: string;
  busy?: boolean;
  notice?: string;
}) {
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [min5xx, setMin5xx] = useState("5");
  const [minP95, setMinP95] = useState("1000");
  const [localSecret, setLocalSecret] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!onAddWebhook || busy || !name.trim() || !url.trim()) return;
    setLocalSecret("");
    const outcome = await onAddWebhook({
      name: name.trim(),
      url: url.trim(),
      min_5xx_per_min: Math.max(1, Number.parseInt(min5xx, 10) || 5),
      min_p95_ms: Math.max(50, Number.parseInt(minP95, 10) || 1000),
    });
    if (outcome !== false) {
      const extracted = extractSigningSecret(outcome);
      if (extracted) setLocalSecret(extracted);
      setName("");
      setUrl("");
    }
  };

  const visibleSecret = signingSecret || localSecret;

  return (
    <section className="panel listPanel" aria-labelledby="w1-admin-telemetry-heading">
      <div className="panelHead">
        <div>
          <p className="eyebrow">PLATFORM OBSERVABILITY</p>
          <h2 id="w1-admin-telemetry-heading">System telemetry &amp; alert webhooks</h2>
        </div>
        <div className="buttonRow">
          {state.kind === "loading" && <span className="softpill">Checking status…</span>}
          {state.kind === "disabled" && (
            <span className="softpill">Not enabled on this workspace</span>
          )}
          {state.kind === "denied" && (
            <span className="softpill">Access denied ({state.status ?? 403})</span>
          )}
          {state.kind === "unavailable" && <span className="softpill">Unavailable</span>}
          {state.kind === "ready" && (
            <>
              <span className="softpill">{number(state.data.total_requests)} req</span>
              <span className="softpill">{number(state.data.error_5xx_count)} 5xx</span>
              <span className="softpill">
                {number(state.data.p95_latency_ms ?? state.data.max_latency_ms)} ms max
              </span>
            </>
          )}
        </div>
      </div>

      {state.kind === "denied" && (
        <p role="alert" className="notice">
          Access denied ({state.status ?? 403}). Re-authenticate with platform.admin permissions.
        </p>
      )}

      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}

      {visibleSecret && (
        <p role="status" className="notice" data-testid="webhook-signing-secret">
          One-time signing secret (save now): <code className="mono">{visibleSecret}</code>
        </p>
      )}

      {state.kind === "ready" && (
        <>
          {state.data.metrics.length === 0 ? (
            <p className="emptyText">No telemetry metrics recorded yet.</p>
          ) : (
            <div
              role="region"
              aria-label="Telemetry metrics table"
              className="tableWrap"
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Route group</th>
                    <th scope="col">Requests</th>
                    <th scope="col">5xx errors</th>
                    <th scope="col">DO busy</th>
                    <th scope="col">Queue depth</th>
                    <th scope="col">Max latency</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data.metrics.map((m) => (
                    <tr key={m.route_group}>
                      <td>{m.route_group}</td>
                      <td>{number(m.request_count)}</td>
                      <td>{number(m.error_5xx_count)}</td>
                      <td>{number(m.do_busy_count)}</td>
                      <td>{number(m.queue_depth)}</td>
                      <td>{number(m.max_latency_ms)} ms</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {state.data.webhooks.length > 0 && (
            <div
              role="region"
              aria-label="Alert webhooks table"
              className="tableWrap"
              tabIndex={0}
              style={{ marginTop: "14px" }}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Webhook</th>
                    <th scope="col">5xx / min</th>
                    <th scope="col">p95 ms</th>
                    <th scope="col">Status</th>
                    <th scope="col">Last fired</th>
                    {onDeleteWebhook && <th scope="col">Controls</th>}
                  </tr>
                </thead>
                <tbody>
                  {state.data.webhooks.map((w, idx) => (
                    <tr key={w.id || w.name + "-" + idx}>
                      <td>{w.name}</td>
                      <td>{number(w.min_5xx_per_min)}</td>
                      <td>{number(w.min_p95_ms)} ms</td>
                      <td>{w.enabled ? "Enabled" : "Paused"}</td>
                      <td>{w.last_fired_at || "Never"}</td>
                      {onDeleteWebhook && (
                        <td>
                          <button
                            type="button"
                            disabled={busy || !w.id}
                            aria-label={`Delete webhook ${w.name}`}
                            onClick={() => void onDeleteWebhook(w.id)}
                          >
                            <Trash2 size={14} /> Delete
                          </button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {onAddWebhook && (
            <form
              onSubmit={submit}
              className="filters"
              style={{ marginTop: "14px", marginBottom: 0 }}
            >
              <label>
                Webhook name
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Primary ops alert"
                  maxLength={80}
                />
              </label>
              <label>
                Webhook URL
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://alerts.example/hook"
                  maxLength={300}
                />
              </label>
              <label>
                Min 5xx / min
                <input
                  type="number"
                  min={1}
                  max={10000}
                  value={min5xx}
                  onChange={(e) => setMin5xx(e.target.value)}
                />
              </label>
              <label>
                Min p95 (ms)
                <input
                  type="number"
                  min={50}
                  max={60000}
                  value={minP95}
                  onChange={(e) => setMinP95(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="primary"
                disabled={busy || !name.trim() || !url.trim()}
              >
                <BellRing size={14} /> Add webhook
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}

export function RateLimitsPanel({
  state,
  onSavePolicy,
  busy = false,
  notice = "",
}: {
  state: PanelState<RateLimitsSnapshot>;
  onSavePolicy?: (input: {
    scope_type: "org" | "token" | "ip";
    scope_id: string;
    rpm_limit: number;
    burst_limit: number;
  }) => void | Promise<boolean | void>;
  busy?: boolean;
  notice?: string;
}) {
  const [scopeType, setScopeType] = useState<"org" | "token" | "ip">("org");
  const [scopeId, setScopeId] = useState("");
  const [rpmLimit, setRpmLimit] = useState("120");
  const [burstLimit, setBurstLimit] = useState("30");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!onSavePolicy || busy || !scopeId.trim()) return;
    const outcome = await onSavePolicy({
      scope_type: scopeType,
      scope_id: scopeId.trim(),
      rpm_limit: Math.max(1, Math.min(100000, Number.parseInt(rpmLimit, 10) || 120)),
      burst_limit: Math.max(1, Math.min(100000, Number.parseInt(burstLimit, 10) || 30)),
    });
    if (outcome !== false) {
      setScopeId("");
    }
  };

  return (
    <section className="panel listPanel" aria-labelledby="w1-admin-ratelimits-heading">
      <div className="panelHead">
        <div>
          <p className="eyebrow">ABUSE PROTECTION</p>
          <h2 id="w1-admin-ratelimits-heading">Rate limits &amp; 429 events</h2>
        </div>
        <div className="buttonRow">
          {state.kind === "loading" && <span className="softpill">Checking status…</span>}
          {state.kind === "disabled" && (
            <span className="softpill">Not enabled on this workspace</span>
          )}
          {state.kind === "denied" && (
            <span className="softpill">Access denied ({state.status ?? 403})</span>
          )}
          {state.kind === "unavailable" && <span className="softpill">Unavailable</span>}
          {state.kind === "ready" && (
            <>
              <span className="softpill">{number(state.data.policies.length)} policies</span>
              <span className="softpill">{number(state.data.events.length)} events</span>
            </>
          )}
        </div>
      </div>

      {state.kind === "denied" && (
        <p role="alert" className="notice">
          Access denied ({state.status ?? 403}). Re-authenticate with platform.admin permissions.
        </p>
      )}

      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}

      {state.kind === "ready" && (
        <>
          {state.data.policies.length === 0 ? (
            <p className="emptyText">No custom rate limit policies.</p>
          ) : (
            <div
              role="region"
              aria-label="Rate limit policies table"
              className="tableWrap"
              tabIndex={0}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Scope</th>
                    <th scope="col">Target</th>
                    <th scope="col">RPM limit</th>
                    <th scope="col">Burst limit</th>
                    <th scope="col">Blocked until</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data.policies.map((p, idx) => (
                    <tr key={(p.id || p.scope_id) + "-" + idx}>
                      <td>{p.scope_type}</td>
                      <td>{p.scope_id}</td>
                      <td>{number(p.rpm_limit)}</td>
                      <td>{number(p.burst_limit)}</td>
                      <td>{p.blocked_until || "Active"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {state.data.events.length > 0 && (
            <div
              role="region"
              aria-label="429 rate limit events table"
              className="tableWrap"
              tabIndex={0}
              style={{ marginTop: "14px" }}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">Window</th>
                    <th scope="col">Scope</th>
                    <th scope="col">Target</th>
                    <th scope="col">Hits</th>
                    <th scope="col">Blocked (429)</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data.events.map((ev, idx) => (
                    <tr key={ev.window_key + "-" + ev.scope_id + "-" + idx}>
                      <td>{ev.window_key}</td>
                      <td>{ev.scope_type}</td>
                      <td>{ev.scope_id}</td>
                      <td>{number(ev.hits)}</td>
                      <td>{number(ev.blocked_hits)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {onSavePolicy && (
            <form
              onSubmit={submit}
              className="filters"
              style={{ marginTop: "14px", marginBottom: 0 }}
            >
              <label>
                Scope type
                <select
                  aria-label="Scope type"
                  style={selectStyle}
                  value={scopeType}
                  onChange={(e) => {
                    const v = e.target.value;
                    setScopeType(v === "token" || v === "ip" ? v : "org");
                  }}
                >
                  <option value="org">org</option>
                  <option value="token">token</option>
                  <option value="ip">ip</option>
                </select>
              </label>
              <label>
                Scope ID
                <input
                  value={scopeId}
                  onChange={(e) => setScopeId(e.target.value)}
                  placeholder="org_... or token/ip"
                  maxLength={128}
                />
              </label>
              <label>
                RPM limit
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={rpmLimit}
                  onChange={(e) => setRpmLimit(e.target.value)}
                />
              </label>
              <label>
                Burst limit
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={burstLimit}
                  onChange={(e) => setBurstLimit(e.target.value)}
                />
              </label>
              <button type="submit" className="primary" disabled={busy || !scopeId.trim()}>
                <Gauge size={14} /> Save policy
              </button>
            </form>
          )}
        </>
      )}
    </section>
  );
}

export function W1PlatformOps({
  client = api,
  revoke,
}: {
  client?: AdminPanelClient;
  revoke?: () => void;
}) {
  const [telemetry, setTelemetry] = useState<PanelState<TelemetrySnapshot>>({ kind: "loading" });
  const [rateLimits, setRateLimits] = useState<PanelState<RateLimitsSnapshot>>({ kind: "loading" });
  const [telemetryBusy, setTelemetryBusy] = useState(false);
  const [telemetryNotice, setTelemetryNotice] = useState("");
  const [signingSecret, setSigningSecret] = useState("");
  const [rateBusy, setRateBusy] = useState(false);
  const [rateNotice, setRateNotice] = useState("");

  const loadAll = useCallback(
    (signal?: AbortSignal) => {
      void client
        .get("w1/telemetry", signal)
        .then(async (res) => {
          if (signal?.aborted) return;
          let extraWebhooks: unknown;
          if (!isRow(res) || !Array.isArray(res.webhooks)) {
            extraWebhooks = await client
              .get("w1/alert-webhooks", signal)
              .catch((whErr: unknown) => {
                if (whErr instanceof ApiError && whErr.denied) throw whErr;
                return undefined;
              });
          }
          if (signal?.aborted) return;
          setTelemetry({ kind: "ready", data: normalizeTelemetry(res, extraWebhooks) });
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.status === 404) {
            setTelemetry({ kind: "disabled" });
          } else if (err instanceof ApiError && err.denied) {
            revoke?.();
            setTelemetry({ kind: "denied", status: err.status });
          } else {
            setTelemetry({ kind: "unavailable" });
          }
        });

      void client
        .get("w1/rate-limits", signal)
        .then((res) => {
          if (signal?.aborted) return;
          setRateLimits({ kind: "ready", data: normalizeRateLimits(res) });
        })
        .catch((err: unknown) => {
          if (signal?.aborted) return;
          if (err instanceof ApiError && err.status === 404) {
            setRateLimits({ kind: "disabled" });
          } else if (err instanceof ApiError && err.denied) {
            revoke?.();
            setRateLimits({ kind: "denied", status: err.status });
          } else {
            setRateLimits({ kind: "unavailable" });
          }
        });
    },
    [client, revoke],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const handleAddWebhook = async (input: {
    name: string;
    url: string;
    min_5xx_per_min: number;
    min_p95_ms: number;
  }): Promise<boolean> => {
    setTelemetryBusy(true);
    setTelemetryNotice("");
    setSigningSecret("");
    try {
      const res = await client.change("w1/alert-webhooks", input, crypto.randomUUID());
      const secret = extractSigningSecret(res);
      if (secret) {
        setSigningSecret(secret);
      }
      setTelemetryNotice("Alert webhook saved.");
      loadAll();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setTelemetry({ kind: "disabled" });
      } else if (err instanceof ApiError && err.denied) {
        revoke?.();
        setTelemetry({ kind: "denied", status: err.status });
        setTelemetryNotice("Access denied.");
      } else {
        setTelemetryNotice("Could not save alert webhook.");
      }
      return false;
    } finally {
      setTelemetryBusy(false);
    }
  };

  const handleDeleteWebhook = async (id: string): Promise<boolean> => {
    if (!id || !client.remove) return false;
    setTelemetryBusy(true);
    setTelemetryNotice("");
    try {
      await client.remove("w1/alert-webhooks/" + encodeURIComponent(id), crypto.randomUUID());
      setTelemetryNotice("Alert webhook deleted.");
      loadAll();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.denied) {
        revoke?.();
        setTelemetry({ kind: "denied", status: err.status });
        setTelemetryNotice("Access denied.");
      } else {
        setTelemetryNotice("Could not delete alert webhook.");
      }
      return false;
    } finally {
      setTelemetryBusy(false);
    }
  };

  const handleSavePolicy = async (input: {
    scope_type: "org" | "token" | "ip";
    scope_id: string;
    rpm_limit: number;
    burst_limit: number;
  }): Promise<boolean> => {
    setRateBusy(true);
    setRateNotice("");
    try {
      await client.change("w1/rate-limits/policies", input, crypto.randomUUID());
      setRateNotice("Rate limit policy updated.");
      loadAll();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setRateLimits({ kind: "disabled" });
      } else if (err instanceof ApiError && err.denied) {
        revoke?.();
        setRateLimits({ kind: "denied", status: err.status });
        setRateNotice("Access denied.");
      } else {
        setRateNotice("Could not update rate limit policy.");
      }
      return false;
    } finally {
      setRateBusy(false);
    }
  };

  return (
    <div style={{ display: "grid", gap: "18px", marginTop: "18px" }}>
      <TelemetryPanel
        state={telemetry}
        busy={telemetryBusy}
        notice={telemetryNotice}
        signingSecret={signingSecret}
        onAddWebhook={handleAddWebhook}
        onDeleteWebhook={client.remove ? handleDeleteWebhook : undefined}
      />
      <RateLimitsPanel
        state={rateLimits}
        busy={rateBusy}
        notice={rateNotice}
        onSavePolicy={handleSavePolicy}
      />
    </div>
  );
}
const columns: Record<
  Exclude<Section, "overview" | "flags" | "commercial" | "control-plane">,
  [string, string][]
> = {
  orgs: [
    ["name", "Organization"],
    ["id", "ID"],
    ["locked", "Access"],
  ],
  agents: [
    ["display_name", "Agent"],
    ["org_id", "Organization"],
    ["status", "Status"],
    ["last_seen_at", "Last seen"],
    ["cooldown_until", "Cooldown until"],
  ],
  tasks: [
    ["title", "Task"],
    ["org_id", "Organization"],
    ["state", "State"],
    ["reason", "Exception"],
    ["updated_at", "Updated"],
  ],
  leases: [
    ["id", "Lease"],
    ["org_id", "Organization"],
    ["task_id", "Task"],
    ["employee_id", "Owner"],
    ["expires_at", "Expires"],
  ],
  github: [
    ["repo_full_name", "Repository"],
    ["org_id", "Organization"],
    ["installation_id", "Installation"],
    ["last_delivery_at", "Last delivery"],
    ["signature_errors_24h", "Signature errors · 24h"],
  ],
  waitlist: [
    ["id", "Request"],
    ["company", "Company"],
    ["status", "Decision"],
    ["created_at", "Requested"],
  ],
  audit: [
    ["action", "Action"],
    ["org_id", "Organization"],
    ["actor", "Actor"],
    ["created_at", "Recorded"],
  ],
};
function display(row: Row, key: string) {
  if (key === "locked")
    return bool(row.locked) === null ? "Unknown" : bool(row.locked) ? "Locked" : "Open";
  const raw = str(row, key);
  if (!raw) return "Unavailable";
  if (key === "actor" && raw.includes("@")) return "Email identity"; // avoid displaying owner/contact addresses
  if (key === "state" || key === "status" || key === "reason") return humanize(raw);
  if (key.endsWith("_at") || key.endsWith("_until")) {
    const numericEpoch = /^\d{10,13}$/.test(raw) ? Number(raw) : null;
    const date =
      numericEpoch === null
        ? new Date(
            /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? raw.replace(" ", "T") + "Z" : raw,
          )
        : new Date(numericEpoch < 1e12 ? numericEpoch * 1000 : numericEpoch);
    return Number.isNaN(date.valueOf())
      ? "Unavailable"
      : date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  return raw;
}
const emptyCopy: Record<Exclude<Section, "overview" | "commercial" | "control-plane">, string> = {
  orgs: "No organizations found.",
  agents: "No agents found.",
  tasks: "No task exceptions found.",
  leases: "No expiring leases found.",
  github: "No installations found.",
  waitlist: "No access requests found.",
  audit: "No matching audit events.",
  flags: "No organization flags found.",
};
function FlagButtons({ r, mutate }: { r: Row; mutate: Actions["mutate"] }) {
  const id = str(r, "org_id");
  return (
    <div className="flagGrid">
      {(["signup", "memory", "dag"] as const).map((k) => {
        const current = bool(r[k]);
        const label = k === "dag" ? "DAG" : humanize(k);
        return (
          <button
            type="button"
            className="flag"
            disabled={current === null || !id}
            aria-label={
              label +
              " for " +
              id +
              ": " +
              (current === null ? "unknown" : current ? "on" : "off") +
              ", change"
            }
            key={k}
            onClick={() =>
              mutate({
                label: (current ? "Disable " : "Enable ") + label,
                target: id,
                route: "orgs/" + encodeURIComponent(id) + "/flags",
                body: { [k]: !current },
              })
            }
          >
            {current ? <Check size={14} /> : <Flag size={14} />} {label}{" "}
            <b>{current === null ? "Unknown" : current ? "On" : "Off"}</b>
          </button>
        );
      })}
    </div>
  );
}
function rowActions(kind: Section, row: Row, a: Actions) {
  const id = str(row, "id"),
    esc = encodeURIComponent(id);
  if (!id) return null;
  if (kind === "orgs")
    return (
      <InternalLink to={"/orgs/" + esc} navigate={a.navigate} className="textLink">
        Inspect <ChevronRight size={14} />
      </InternalLink>
    );
  if (kind === "agents")
    return (
      <button
        onClick={() =>
          a.mutate({
            label: "Reset breaker",
            target: str(row, "display_name") || id,
            route: "agents/" + esc + "/reset-breaker",
            body: {},
          })
        }
      >
        Reset breaker
      </button>
    );
  if (kind === "waitlist" && ["pending", "requested"].includes(str(row, "status").toLowerCase()))
    return (
      <div className="buttonRow">
        {["approve", "reject"].map((action) => (
          <button
            key={action}
            onClick={() =>
              a.mutate({
                label: humanize(action) + " request",
                target: id,
                route: "waitlist/" + esc + "/" + action,
                body: {},
              })
            }
          >
            {humanize(action)}
          </button>
        ))}
      </div>
    );
  return null;
}
export function Records({
  kind,
  rows,
  actions,
}: {
  kind: Exclude<Section, "overview" | "commercial" | "control-plane">;
  rows: Row[];
  actions: Actions;
}) {
  const cols: [string, string][] = kind === "flags" ? [["org_id", "Organization"]] : columns[kind];
  const hasControls = ["orgs", "agents", "waitlist", "flags"].includes(kind);
  return (
    <section className="panel listPanel">
      <div className="panelHead">
        <div>
          <p className="eyebrow">PLATFORM RECORDS</p>
          <h2>
            {kind === "audit"
              ? "Event history"
              : kind === "flags"
                ? "Organization controls"
                : "Current records"}
          </h2>
        </div>
        <div className="buttonRow">
          <span className="softpill">
            {number(rows.length)} {rows.length === 1 ? "record" : "records"}
          </span>
          {kind === "waitlist" && (
            <button onClick={actions.exportCsv}>
              <Download size={14} /> Export CSV
            </button>
          )}
        </div>
      </div>
      {!rows.length ? (
        <div className="empty">
          <ClipboardList size={26} />
          <h3>{emptyCopy[kind]}</h3>
          <p>Refresh to check for updates.</p>
        </div>
      ) : (
        <div role="region" aria-label="Records table" className="tableWrap" tabIndex={0}>
          <table>
            <thead>
              <tr>
                {cols.map(([key, label]) => (
                  <th key={key} scope="col">
                    {label}
                  </th>
                ))}
                {hasControls && <th scope="col">Controls</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={(str(row, "id") || str(row, "org_id")) + "-" + i}>
                  {cols.map(([key]) => (
                    <td key={key}>{display(row, key)}</td>
                  ))}
                  {hasControls && (
                    <td>
                      {kind === "flags" ? (
                        <FlagButtons r={row} mutate={actions.mutate} />
                      ) : (
                        rowActions(kind, row, actions)
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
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

export function Organization({ row, actions }: { row: Row; actions: Actions }) {
  const id = str(row, "id"),
    locked = bool(row.locked);
  return (
    <section className="panel detail">
      <InternalLink to="/orgs" navigate={actions.navigate} className="textLink">
        ← Organizations
      </InternalLink>
      <h2>{str(row, "name") || "Organization detail"}</h2>
      <p className="mono">{id}</p>
      <div className="detailRow">
        <div>
          <ShieldCheck size={18} />
          <b>Organization access</b>
          <small>{locked === null ? "Unknown" : locked ? "Locked" : "Open"}</small>
        </div>
        <button
          disabled={locked === null || !id}
          onClick={() =>
            actions.mutate({
              label: locked ? "Unlock organization" : "Lock organization",
              target: str(row, "name") || id,
              route: "orgs/" + encodeURIComponent(id) + (locked ? "/unlock" : "/lock"),
              body: {},
            })
          }
        >
          {locked ? "Unlock" : "Lock"} organization
        </button>
      </div>
      <div className="detailRow">
        <div>
          <Flag size={18} />
          <b>Feature flags</b>
        </div>
        <FlagButtons
          r={{ ...(isRow(row.flags) ? row.flags : {}), org_id: id }}
          mutate={actions.mutate}
        />
      </div>
    </section>
  );
}
