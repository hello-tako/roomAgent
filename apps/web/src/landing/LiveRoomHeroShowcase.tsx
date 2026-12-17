import { ArrowRight, Check, ChevronDown, Moon, Sun } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AGENT_BRANDS, AgentBadgeAvatar, type AgentBrandId } from "../shared/agent-logos";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  GlassBoxThoughtIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { useSafeTheme } from "../shared/theme";

type TabId = "swarm" | "timetravel" | "zerotrust" | "finops" | "compliance";
type TraceTuple = readonly [string, string, string];
type DiffTuple = readonly ["del" | "add", string, string];
type PresenceTuple = readonly [AgentBrandId, string, "online" | "working"];

type PlaygroundTuple = readonly [
  id: TabId,
  room: string,
  tabLabel: string,
  shortLabel: string,
  presence: readonly PresenceTuple[],
  pill: string,
  pillMeta: string,
  e1: readonly [AgentBrandId, string, string, string, readonly TraceTuple[]],
  e2: readonly [AgentBrandId, string, string, readonly DiffTuple[]],
  e3: readonly [AgentBrandId, string, string, string, string],
  footLeft: string,
  footRight: string,
];

const PLAYGROUND_TABS: readonly PlaygroundTuple[] = [
  [
    "swarm",
    "#swarm-hyperion",
    "Swarm & Glass-Box",
    "Swarm",
    [
      ["claude", "Executor", "working"],
      ["codex", "Critic", "online"],
      ["gemini", "Synthesizer", "online"],
    ],
    "src/auth/oauth-route.ts",
    "TTL 14m",
    [
      "claude",
      "10:42:08",
      "Stage 2/5 parallel_execute: disjoint path leases locked across 3 swarm branches.",
      "3 calls · 384ms",
      [
        ["swarm.fan_out", "fan_out -> critique_debate", "3 BRANCHES · 16ms"],
        ["lease.acquire", "src/auth/oauth-route.ts", "GRANTED · 14ms"],
        ["worktree.exec", "isolated_no_internet", "18/18 PASS · 354ms"],
      ],
    ],
    [
      "codex",
      "Critique debate settled redirect host check inside leased scope.",
      "Rubric 97/100",
      [
        ["del", "84", "return uri.startsWith('http://127.0.0.1');"],
        ["add", "84", "const u = new URL(uri);"],
        ["add", "85", "return u.hostname === '127.0.0.1' && u.protocol === 'http:';"],
      ],
    ],
    [
      "gemini",
      "Synthesized branch diffs and sealed worktree receipt.",
      "9f4e2a8c",
      "Advance Swarm & Merge",
      "Swarm Merged · Sealed",
    ],
    "5-stage Swarm · Disjoint leases",
    "Budget $0.14 / $0.50",
  ],
  [
    "timetravel",
    "#branch-dpop",
    "Time-Travel Branching",
    "Time-Travel",
    [
      ["claude", "Snapshot", "online"],
      ["cursor", "Branch A", "working"],
      ["gemini", "4-Plane Diff", "online"],
    ],
    "checkpoint seq 41",
    "CoW Branch",
    [
      "claude",
      "11:05:12",
      "Created atomic CoW checkpoint and forked speculative room branch.",
      "3 calls · 212ms",
      [
        ["checkpoint.put", "label: pre-dpop-refactor", "SEQ 41 · 19ms"],
        ["room.branch", "mode: speculative", "FORKED · 44ms"],
        ["branch.diff", "crdt + artifacts + evals + kg", "0 CONFLICTS · 149ms"],
      ],
    ],
    [
      "cursor",
      "4-Plane diff shows +9 rubric lift with zero artifact conflicts.",
      "Eval 88 -> 97",
      [
        ["del", "12", "plane.evals: score=88 | plane.kg: nodes=14"],
        ["add", "12", "plane.evals: score=97 | plane.kg: nodes=17 (0 conflicts)"],
      ],
    ],
    [
      "gemini",
      "Ready to selectively merge CRDT, Artifacts, and KG planes.",
      "7c2d91b4",
      "Merge Selected Planes",
      "4 Planes Merged · Receipt",
    ],
    "Atomic CoW Snapshot & Speculative Branch",
    "0 Conflicts · Verified",
  ],
  [
    "zerotrust",
    "#firewall-hitl",
    "Zero-Trust Firewall & Passkey",
    "Zero-Trust",
    [
      ["claude", "DPoP Client", "online"],
      ["codex", "ABAC Engine", "working"],
      ["gemini", "FIDO2 Gate", "online"],
    ],
    "kmr_ett_* + RFC 9449",
    "4-Tier ABAC",
    [
      "codex",
      "12:14:20",
      "Simulated 10,000 events and blocked unpinned remote MCP schema mutation.",
      "3 calls · 68ms",
      [
        ["dpop.verify", "kmr_ett_9a4c -> POST /mcp", "BOUND · 9ms"],
        ["abac.eval", "tier: org · tool.pin != verified", "FORBID · 11ms"],
        ["hitl.stepup", "RFC 9470 FIDO2 ES256", "CHALLENGE · 48ms"],
      ],
    ],
    [
      "claude",
      "Enforced pinned schema hash and escalated release merge to Passkey.",
      "ENFORCE Mode",
      [
        ["del", "19", "policy.effect: SHADOW_ENFORCE // allow unpinned"],
        ["add", "19", "policy.effect: FORBID // pin_sha256 required"],
        ["add", "20", "release.merge: ESCALATE_HITL (WebAuthn ES256)"],
      ],
    ],
    [
      "gemini",
      "Hardware Passkey assertion bound to payload digest.",
      "4b8f1e6a",
      "Confirm FIDO2 Passkey",
      "Passkey Verified · Approved",
    ],
    "Zero self-approval · Universal DPoP",
    "RFC 9470 ES256 Active",
  ],
  [
    "finops",
    "#finops-otel",
    "FinOps Microcent & OTel",
    "FinOps",
    [
      ["claude", "Model Router", "online"],
      ["codex", "Span Tracer", "working"],
      ["gemini", "Breaker", "online"],
    ],
    "70% Economy / 90% Cap",
    "OTel GenAI",
    [
      "claude",
      "13:28:04",
      "Stepped department routing down to economy tier at 74% budget utilization.",
      "3 spans · 920ms",
      [
        ["gen_ai.chat", "in=4.2k out=0.9k · 1.4M μ¢", "OK · 540ms"],
        ["gen_ai.tool", "worktree.test · 450k μ¢", "OK · 320ms"],
        ["breaker.ewma", "ratio=3.1x · loop=6 turns", "TRIPPED · 60ms"],
      ],
    ],
    [
      "codex",
      "Per-org KMS DEK v2 rotated and circuit-breaker halted runaway loop.",
      "KMS enc:v2:",
      [
        ["del", "07", "routing.tier: primary (92% budget burn)"],
        ["add", "07", "routing.tier: fallback_90 + breaker.tripped=true"],
      ],
    ],
    [
      "gemini",
      "Inspect OTel flamegraph spans and reset breaker after fix.",
      "6d10a4e9",
      "Reset Circuit-Breaker",
      "Breaker Reset · Primary Ready",
    ],
    "Microcent Ledger · 70%/90% Auto-Downgrade",
    "Spend $0.09 / $5.00",
  ],
  [
    "compliance",
    "#audit-ocsf",
    "Public Replay & Compliance",
    "Compliance",
    [
      ["claude", "Exporter", "online"],
      ["codex", "OCSF Stream", "online"],
      ["gemini", "Watchdog", "working"],
    ],
    "EU AI Act · SOC 2 · ISO",
    "Ed25519 + JCS",
    [
      "claude",
      "14:40:18",
      "Signed 30-day compliance bundle with Ed25519 + RFC 8785 JCS + Merkle root.",
      "3 checks · 142ms",
      [
        ["evidence.sign", "EU AI Act + SOC 2 + ISO-42001", "ED25519 · 24ms"],
        ["siem.ocsf", "Datadog + R2 WORM (v1.1)", "IP-PINNED · 62ms"],
        ["watchdog.scan", "Tarjan SCC + Lease Fence", "99/100 · 56ms"],
      ],
    ],
    [
      "codex",
      "OCSF v1.1 API Activity & DLP-scrubbed replay verified cleanly.",
      "DLP Scrubbed",
      [
        ["del", "04", ["raw_token", "kmr_live_redacted_before_publish"].join(": ")],
        ["add", "04", "ocsf.class_uid: 6003 | dlp_scrubbed: true"],
        ["add", "05", "bundle_jcs_sha256: 8c4a91d2f0e3b71a"],
      ],
    ],
    [
      "gemini",
      "Merkle inclusion proof and Ed25519 signature verified.",
      "8c4a91d2",
      "Verify Ed25519 & Merkle",
      "Signature + Merkle Verified",
    ],
    "Ed25519 · OCSF v1.1 · Self-Healing Watchdog",
    "Resilience 99/100",
  ],
];

function EventCard({
  brand,
  seq,
  right,
  summary,
  tone = "default",
  children,
}: {
  brand: AgentBrandId;
  seq: string;
  right: ReactNode;
  summary: string;
  tone?: "default" | "accent" | "success";
  children: ReactNode;
}) {
  return (
    <article className="k-event-card" data-tone={tone}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <AgentBadgeAvatar brandId={brand} size={24} />
          <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
            {AGENT_BRANDS[brand].name}
          </span>
          <span className="rounded-md bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--k-accent)]">
            {seq}
          </span>
        </div>
        {right}
      </div>
      <p className="mt-2 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">{summary}</p>
      {children}
    </article>
  );
}

export function LiveRoomHeroShowcase() {
  const { theme, toggleTheme } = useSafeTheme();
  const [activeId, setActiveId] = useState<TabId>("swarm");
  const [toggles, setToggles] = useState<Record<string, boolean>>({});

  const [id, room, , , presence, pill, pillMeta, e1, e2, e3, footLeft, footRight] =
    PLAYGROUND_TABS.find((item) => item[0] === activeId) ?? PLAYGROUND_TABS[0]!;
  const isTraceOpen = Boolean(toggles[`t:${id}`]);
  const isConfirmed = Boolean(toggles[`a:${id}`]);
  const flip = (key: string) => setToggles((prev) => ({ ...prev, [key]: !prev[key] }));
  const isDark = theme === "dark";

  return (
    <div
      aria-label="Interactive 5-tab Kumiro V10 live product playground"
      data-testid="v10-hero-playground"
      className="k-showcase-shell"
    >
      <div className="k-prism-rule h-[2px] w-full" aria-hidden="true" />

      <div className="k-showcase-head sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="k-proto-badge h-6 w-6 shrink-0 rounded-lg">
              <ConvergenceRoomIcon size={14} />
            </span>
            <span className="truncate font-mono text-[12.5px] font-semibold text-[var(--k-text)]">
              {room}
            </span>
            <span className="k-tone-pill" data-tone="success">
              <span
                className="k-live-dot h-1.5 w-1.5 rounded-full bg-[var(--k-success)]"
                aria-hidden="true"
              />
              V10 LIVE
            </span>
          </div>

          <button
            type="button"
            data-testid="showcase-theme-toggle"
            aria-pressed={isDark}
            aria-label={
              isDark ? "Switch playground to Light theme" : "Switch playground to Dark theme"
            }
            onClick={toggleTheme}
            className="k-btn-compact inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
          >
            {isDark ? (
              <>
                <Sun className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
                <span>Light</span>
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
                <span>Dark</span>
              </>
            )}
          </button>
        </div>

        <div
          role="tablist"
          aria-label="Kumiro V10 product playground scenarios"
          className="mt-2.5 flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-1"
        >
          {PLAYGROUND_TABS.map(([sid, , fullLabel, shortLabel]) => (
            <button
              key={sid}
              type="button"
              role="tab"
              aria-selected={sid === id}
              data-testid={`hero-tab-${sid}`}
              onClick={() => setActiveId(sid)}
              className={`k-btn-compact rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                sid === id
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              <span className="sm:hidden">{shortLabel}</span>
              <span className="hidden sm:inline">{fullLabel}</span>
            </button>
          ))}
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {presence.map(([brandId, role, status]) => (
              <div key={role} className="k-presence-chip">
                <AgentBadgeAvatar brandId={brandId} size={22} status={status} />
                <div className="leading-tight">
                  <div className="text-[11px] font-semibold text-[var(--k-text)]">
                    {AGENT_BRANDS[brandId].name}
                  </div>
                  <div className="font-mono text-[9.5px] text-[var(--k-text-muted)]">{role}</div>
                </div>
              </div>
            ))}
          </div>

          <div
            translate="no"
            className="notranslate k-tone-pill max-w-full rounded-lg"
            data-tone="cyan"
          >
            <DeterministicLeaseIcon size={13} />
            <span className="truncate">
              {pill} · {pillMeta}
            </span>
          </div>
        </div>
      </div>

      <div className="space-y-3 bg-[var(--k-bg)] p-3.5 sm:p-4">
        <EventCard
          brand={e1[0]}
          seq="seq 41"
          summary={e1[2]}
          right={
            <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">{e1[1]} UTC</span>
          }
        >
          <div className="mt-2.5">
            <button
              type="button"
              aria-expanded={isTraceOpen}
              onClick={() => flip(`t:${id}`)}
              className="k-trace-btn k-btn-compact"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <GlassBoxThoughtIcon size={14} className="text-[var(--k-violet)]" />
                <span className="truncate">Glass-Box trace · {e1[3]}</span>
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 transition-transform ${isTraceOpen ? "text-[var(--k-accent)]" : "-rotate-90 text-[var(--k-text-muted)]"}`}
                aria-hidden="true"
              />
            </button>

            {isTraceOpen && (
              <div
                translate="no"
                className="notranslate mt-2 space-y-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-2.5 font-mono text-[11px]"
              >
                {e1[4].map(([tool, target, result]) => (
                  <div
                    key={tool}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--k-surface)] px-2.5 py-1.5"
                  >
                    <span className="font-semibold text-[var(--k-violet)]">{tool}</span>
                    <span className="truncate text-[var(--k-text-secondary)]">{target}</span>
                    <span className="ml-auto text-[var(--k-success)]">{result}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </EventCard>

        <EventCard
          brand={e2[0]}
          seq="seq 42"
          summary={e2[1]}
          right={
            <span className="k-tone-pill" data-tone="success">
              {e2[2]}
            </span>
          }
        >
          <div translate="no" className="notranslate k-diff-box">
            <div className="k-diff-head">
              <span className="font-medium text-[var(--k-text)]">{pill}</span>
              <span className="inline-flex items-center gap-1 text-[var(--k-cyan-text)]">
                <DeterministicLeaseIcon size={12} />
                {pillMeta}
              </span>
            </div>
            <div
              tabIndex={0}
              aria-label="Inline diff preview"
              className="overflow-x-auto p-1.5 leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
            >
              {e2[3].map(([kind, lineNo, code], idx) => (
                <div key={`${lineNo}-${idx}`} className="k-diff-line" data-kind={kind}>
                  <span className="w-5 shrink-0 text-right font-semibold select-none">
                    {lineNo}
                  </span>
                  <span className="w-3 shrink-0 font-bold select-none">
                    {kind === "del" ? "-" : "+"}
                  </span>
                  <span>{code}</span>
                </div>
              ))}
            </div>
          </div>
        </EventCard>

        <EventCard
          brand={e3[0]}
          seq="seq 43"
          summary={e3[1]}
          tone={isConfirmed ? "success" : "accent"}
          right={
            <span
              translate="no"
              className="notranslate inline-flex items-center gap-1 font-mono text-[10.5px] font-medium text-[var(--k-text-secondary)]"
            >
              <MerkleAuditIcon size={12} className="text-[var(--k-accent)]" />
              sha256:{e3[2]}
            </span>
          }
        >
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-pressed={isConfirmed}
              onClick={() => flip(`a:${id}`)}
              className={`k-btn-compact px-3.5 py-2 text-[12.5px] ${
                isConfirmed
                  ? "inline-flex items-center gap-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-surface)] font-semibold text-[var(--k-success)] shadow-[var(--k-shadow-xs)]"
                  : "k-btn-primary"
              }`}
            >
              {isConfirmed ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{e3[4]}</span>
                </>
              ) : (
                <>
                  <ZeroTrustHitlIcon size={15} />
                  <span>{e3[3]}</span>
                </>
              )}
            </button>
            {isConfirmed && (
              <button
                type="button"
                onClick={() => flip(`a:${id}`)}
                className="k-btn-secondary k-btn-compact px-2.5 py-1.5 font-mono text-[11px]"
              >
                Reset
              </button>
            )}
          </div>
        </EventCard>
      </div>

      <div className="k-showcase-foot">
        <span className="inline-flex items-center gap-1.5">
          <ZeroTrustHitlIcon size={13} className="text-[var(--k-accent)]" />
          {footLeft}
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <FinOpsBreakerIcon size={13} className="text-[var(--k-cyan-text)]" />
            {footRight}
          </span>
          <Link
            to="/replay/architecture-preview"
            data-testid="showcase-replay-cta"
            className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-[var(--k-accent)] hover:underline"
          >
            <span>Open Replay</span>
            <ArrowRight className="h-3 w-3" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </div>
  );
}
