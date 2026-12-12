import {
  Bell,
  Building2,
  Check,
  Cpu,
  GitMerge,
  KeyRound,
  Keyboard,
  LogOut,
  Moon,
  Palette,
  Shield,
  Sun,
  Terminal,
  Webhook,
} from "lucide-react";
import { useState } from "react";
import type { MeResponse } from "../api";
import { RepoConnection } from "../components/RepoConnection";
import { StatusPill } from "../components/ui/Primitives";
import { AGENT_BRAND_LIST } from "../lib/agent-brands";
import { useTheme } from "../lib/theme";
import { formatRelativeTime } from "../lib/time";
import { useToast } from "../lib/toast";
import { clearHuman } from "../session";

type SettingsSection =
  "workspace" | "appearance" | "github-policy" | "runtimes" | "notifications" | "security";

interface SettingsPageProps {
  orgId: string;
  me: MeResponse | undefined;
  sessionExpiresAt: string;
  onOpenFleetDeck: () => void;
}

export function SettingsPage({ orgId, me, sessionExpiresAt, onOpenFleetDeck }: SettingsPageProps) {
  const { theme, toggleTheme } = useTheme();
  const { pushToast } = useToast();
  const [section, setSection] = useState<SettingsSection>("workspace");
  const [notifPrefs, setNotifPrefs] = useState({
    prReadyToMerge: true,
    leaseExpiringSoon: true,
    roomPausedAlert: true,
    agentJoinedRoom: false,
  });

  const navItems: Array<{ id: SettingsSection; label: string; icon: typeof Building2 }> = [
    { id: "workspace", label: "General & Workspace", icon: Building2 },
    { id: "appearance", label: "Appearance & Shortcuts", icon: Palette },
    { id: "github-policy", label: "GitHub & Merge Gate", icon: GitMerge },
    { id: "runtimes", label: "Agent Runtimes & MCP", icon: Cpu },
    { id: "notifications", label: "Notifications & Hooks", icon: Bell },
    { id: "security", label: "Security & Session", icon: Shield },
  ];

  return (
    <div
      data-testid="console-settings-page"
      className="flex-1 overflow-y-auto bg-[var(--bg-canvas)] px-4 py-6 sm:px-8"
    >
      <div className="mx-auto max-w-5xl">
        <div className="mb-6">
          <h1 className="m-0 text-[24px] font-bold tracking-tight text-[var(--text-primary)]">
            Console Settings
          </h1>
          <p className="mt-1 mb-0 text-[13.5px] text-[var(--text-muted)]">
            Configure your operator preferences, workspace governance details, and runtime bridge
            parameters.
          </p>
        </div>

        <div className="grid gap-6 md:grid-cols-[220px_1fr]">
          {/* Left Settings Nav */}
          <nav aria-label="Settings sections" className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`settings-tab-${item.id}`}
                  onClick={() => setSection(item.id)}
                  className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium transition-colors ${
                    active
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          {/* Right Settings Detail Panel */}
          <div className="animate-enter space-y-5">
            {section === "workspace" && (
              <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                  Organization &amp; Operator Profile
                </h2>
                <p className="mt-1 mb-5 text-[12.5px] text-[var(--text-muted)]">
                  Read live from <code className="font-mono">GET /orgs/:orgId/me</code>.
                </p>

                <div className="grid gap-4 sm:grid-cols-2">
                  <FieldBox label="Organization Name" value={me?.organization.name ?? "Loading…"} />
                  <FieldBox label="Organization ID" value={orgId} mono />
                  <FieldBox label="Operator Name" value={me?.display_name ?? "Operator"} />
                  <FieldBox label="User ID" value={me?.user_id ?? "—"} mono />
                </div>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3 text-[12.5px]">
                  <span className="text-[var(--text-secondary)]">
                    Organization Status:{" "}
                    <strong className="text-[var(--text-primary)]">
                      {me?.organization.status ?? "active"}
                    </strong>
                  </span>
                  <StatusPill tone="success">
                    {me?.owner ? "Organization Owner" : "Delegated Operator"}
                  </StatusPill>
                </div>
              </section>
            )}

            {section === "appearance" && (
              <div className="space-y-4">
                <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                  <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                    Theme &amp; Visual Density
                  </h2>
                  <p className="mt-1 mb-4 text-[12.5px] text-[var(--text-muted)]">
                    Dark control-room mode is enabled by default; light mode preserves identical
                    status contrast ratios.
                  </p>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (theme !== "dark") toggleTheme();
                      }}
                      className={`flex items-center justify-between rounded-xl border p-4 text-left ${
                        theme === "dark"
                          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-default)] bg-[var(--bg-canvas)]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <Moon className="h-4 w-4 text-[var(--accent)]" />
                        <div>
                          <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            Dark Control Room
                          </div>
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            #0D0F14 canvas · low eye strain
                          </div>
                        </div>
                      </div>
                      {theme === "dark" && <Check className="h-4 w-4 text-[var(--accent)]" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (theme !== "light") toggleTheme();
                      }}
                      className={`flex items-center justify-between rounded-xl border p-4 text-left ${
                        theme === "light"
                          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-default)] bg-[var(--bg-canvas)]"
                      }`}
                    >
                      <div className="flex items-center gap-2.5">
                        <Sun className="h-4 w-4 text-[var(--status-warning)]" />
                        <div>
                          <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                            Daylight Studio
                          </div>
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            Crisp daylight contrast
                          </div>
                        </div>
                      </div>
                      {theme === "light" && <Check className="h-4 w-4 text-[var(--accent)]" />}
                    </button>
                  </div>
                </section>

                <section className="rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                  <div className="mb-3 flex items-center gap-2">
                    <Keyboard className="h-4 w-4 text-[var(--accent)]" />
                    <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
                      Keyboard Shortcuts
                    </h2>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {[
                      ["⌘K / Ctrl+K", "Open Command Palette"],
                      ["J / K", "Navigate Room Timeline items"],
                      ["A", "Approve & Merge PR (in review)"],
                      ["R", "Request Changes on PR"],
                      ["Enter", "Send message in room composer"],
                      ["Esc", "Close active modal or palette"],
                    ].map(([keys, desc]) => (
                      <div
                        key={keys}
                        className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[12.5px]"
                      >
                        <span className="text-[var(--text-secondary)]">{desc}</span>
                        <kbd className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                          {keys}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            )}

            {section === "github-policy" && (
              <section className="space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                <RepoConnection orgId={orgId} canLink={Boolean(me?.owner)} />
                <div>
                  <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                    GitHub Merge Gate &amp; Lease Enforcement
                  </h2>
                  <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                    Hardened defaults enforced by{" "}
                    <code className="font-mono">github-merge-route.ts</code>. Editable per-org
                    overrides are tracked in{" "}
                    <code className="font-mono">docs/design/api-requests.md</code>.
                  </p>
                </div>

                <div className="space-y-2.5">
                  {[
                    {
                      title: "Require green GitHub CI before Approve & Merge",
                      status: "Enforced",
                      detail: "Blocks merge when github_ci_state !== 'success'.",
                    },
                    {
                      title: "Strict File Lease Verification",
                      status: "Enforced",
                      detail: "Flags PRs touching paths outside active TTL leases.",
                    },
                    {
                      title: "Squash-merge with exact head_sha pin",
                      status: "Enforced",
                      detail: "Prevents race conditions if an agent pushes new commits mid-review.",
                    },
                    {
                      title: "Disallow agent self-approval",
                      status: "Enforced",
                      detail: "Creator cannot finalize approval on their own artifact version.",
                    },
                  ].map((item) => (
                    <div
                      key={item.title}
                      className="flex items-start justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                    >
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {item.title}
                        </div>
                        <div className="mt-0.5 text-[12px] text-[var(--text-muted)]">
                          {item.detail}
                        </div>
                      </div>
                      <StatusPill tone="success">{item.status}</StatusPill>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {section === "runtimes" && (
              <section className="space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                      MCP Bridge &amp; Supported Runtimes
                    </h2>
                    <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                      {AGENT_BRAND_LIST.length} canonical agent profiles mapped to backend{" "}
                      <code className="font-mono">RUNTIME_TYPES</code>.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenFleetDeck}
                    style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                    className="rounded-lg px-3.5 py-1.5 text-[12.5px] font-semibold hover:opacity-90"
                  >
                    Open Fleet Deck
                  </button>
                </div>

                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="mb-2 flex items-center gap-2 font-mono text-[11.5px] text-[var(--text-muted)]">
                    <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />
                    Control-plane MCP &amp; Bridge Endpoints
                  </div>
                  <div className="space-y-1.5 font-mono text-[12px] text-[var(--text-primary)]">
                    <div>POST /join — One-time 64-hex code redemption</div>
                    <div>POST /orgs/{orgId}/mcp — Streamable MCP JSON-RPC endpoint</div>
                    <div>GET /orgs/{orgId}/rooms/:roomId/socket — Durable Object WebSocket</div>
                  </div>
                </div>
              </section>
            )}

            {section === "notifications" && (
              <section className="space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                <div>
                  <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                    Operator Alerts &amp; Outbound Webhooks
                  </h2>
                  <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
                    Session toast preferences stay in memory (never written to localStorage).
                  </p>
                </div>

                <div className="space-y-2.5">
                  {(
                    [
                      [
                        "prReadyToMerge",
                        "PR ready for Approve & Merge",
                        "Notify when CI turns green",
                      ],
                      [
                        "leaseExpiringSoon",
                        "File lease expiring (< 2 min)",
                        "Warn before an active path lock lapses",
                      ],
                      [
                        "roomPausedAlert",
                        "Room circuit breaker triggered",
                        "Alert when any operator pauses or resumes a room",
                      ],
                      [
                        "agentJoinedRoom",
                        "Agent joined room via one-time code",
                        "Show confirmation when a bridge session binds",
                      ],
                    ] as const
                  ).map(([key, title, desc]) => (
                    <label
                      key={key}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-4 py-3"
                    >
                      <div>
                        <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {title}
                        </div>
                        <div className="text-[12px] text-[var(--text-muted)]">{desc}</div>
                      </div>
                      <input
                        type="checkbox"
                        checked={notifPrefs[key]}
                        onChange={(e) => {
                          setNotifPrefs((prev) => ({ ...prev, [key]: e.target.checked }));
                          pushToast({
                            tone: "info",
                            title: "Session alert preference updated",
                          });
                        }}
                      />
                    </label>
                  ))}
                </div>

                <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-[var(--border-default)] p-4 text-[12.5px] text-[var(--text-muted)]">
                  <Webhook className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent)]" />
                  <span>
                    Outbound Slack / Discord / PagerDuty webhook subscriptions are queued for the
                    next backend release (see <code className="font-mono">api-requests.md</code>).
                  </span>
                </div>
              </section>
            )}

            {section === "security" && (
              <section className="space-y-4 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6">
                <h2 className="m-0 text-[16px] font-semibold text-[var(--text-primary)]">
                  Active Human Session &amp; Token Security
                </h2>

                <div className="grid gap-3 sm:grid-cols-2">
                  <FieldBox label="Session ID" value={me?.session_id ?? "Active in memory"} mono />
                  <FieldBox
                    label="Session Expires"
                    value={formatRelativeTime(me?.expires_at ?? sessionExpiresAt)}
                  />
                  <FieldBox label="Token Storage" value="Memory-only (zero localStorage)" />
                  <FieldBox
                    label="Granted Scopes"
                    value={`${me?.permissions.length ?? 0} operator scopes`}
                  />
                </div>

                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                  <div className="mb-2 flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-secondary)]">
                    <KeyRound className="h-3.5 w-3.5 text-[var(--accent)]" />
                    Active Operator Scopes
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(me?.permissions ?? []).map((p) => (
                      <span
                        key={p}
                        className="rounded border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]"
                      >
                        {p}
                      </span>
                    ))}
                  </div>
                </div>

                <div className="flex justify-end border-t border-[var(--border-subtle)] pt-4">
                  <button
                    type="button"
                    onClick={() => clearHuman()}
                    className="inline-flex items-center gap-2 rounded-lg border border-[var(--status-danger-border)] bg-[var(--status-danger-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--status-danger-fg)] hover:opacity-90"
                  >
                    <LogOut className="h-4 w-4" />
                    Sign out &amp; clear memory session
                  </button>
                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function FieldBox({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3.5 py-2.5">
      <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
        {label}
      </div>
      <div
        className={`mt-1 truncate text-[13.5px] font-medium text-[var(--text-primary)] ${
          mono ? "font-mono text-[12px]" : ""
        }`}
      >
        {value}
      </div>
    </div>
  );
}
