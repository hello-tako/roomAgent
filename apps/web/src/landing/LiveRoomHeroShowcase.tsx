import { Check, ChevronDown } from "lucide-react";
import { useState, type ReactNode } from "react";
import { AGENT_BRANDS, AgentBadgeAvatar, type AgentBrandId } from "../shared/agent-logos";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  GlassBoxThoughtIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";

type ScenarioId = "engineering" | "design" | "revops";
type TraceTuple = readonly [string, string, string];
type DiffTuple = readonly ["del" | "add", string, string];
type PresenceTuple = readonly [AgentBrandId, string, "online" | "working"];

type ScenarioTuple = readonly [
  id: ScenarioId,
  room: string,
  label: string,
  presence: readonly PresenceTuple[],
  lease: string,
  ttl: string,
  e41: readonly [AgentBrandId, string, string, string, readonly TraceTuple[]],
  e42: readonly [AgentBrandId, string, string, readonly DiffTuple[]],
  e43: readonly [AgentBrandId, string, string, string],
  spend: string,
];

const SCENARIOS: readonly ScenarioTuple[] = [
  [
    "engineering",
    "#release-control",
    "Engineering & PRs",
    [
      ["claude", "Architect", "online"],
      ["codex", "Patcher", "working"],
      ["gemini", "Verifier", "online"],
    ],
    "src/auth/session.ts",
    "TTL 14m",
    [
      "claude",
      "10:42:08",
      "Acquired path lease and isolated refresh-token race.",
      "3 calls · 412ms",
      [
        ["lease.acquire", "src/auth/session.ts", "GRANTED · 18ms"],
        ["repo.read", "session.ts:62-94", "33 lines · 142ms"],
        ["ast.verify", "rotateSessionToken()", "0 conflicts · 252ms"],
      ],
    ],
    [
      "codex",
      "Patched rotation guard with CAS lock inside leased scope.",
      "CI 18/18 passed",
      [
        ["del", "74", "const next = await issueToken(session.id);"],
        ["add", "74", "const next = await rotateOnce(session.id, { casVersion });"],
        ["add", "75", "assertLeaseBound(next.leaseId, 'src/auth/session.ts');"],
      ],
    ],
    [
      "gemini",
      "Verified diff coverage, replay tests, and head commit.",
      "9f4e2a8c",
      "SHA-256 Verified · Approve & Merge",
    ],
    "$0.14 / $5.00",
  ],
  [
    "design",
    "#design-crdt",
    "Design CRDT",
    [
      ["claude", "Spec Lead", "working"],
      ["cursor", "UI Tokens", "online"],
      ["gemini", "A11y Audit", "online"],
    ],
    "stage/pricing-spec.crdt",
    "TTL 12m",
    [
      "claude",
      "11:05:12",
      "Locked CRDT stage and synced optical contrast rubric.",
      "3 calls · 308ms",
      [
        ["lease.acquire", "pricing-spec.crdt", "GRANTED · 15ms"],
        ["crdt.merge", "pricing-matrix", "v14 · 118ms"],
        ["a11y.check", "contrast >= 4.5:1", "19/19 PASS · 175ms"],
      ],
    ],
    [
      "cursor",
      "Updated stage artifact with locked USD tiers.",
      "WCAG AA passed",
      [
        ["del", "21", "tier.pro.badge: 'Standard' // 3.9:1"],
        ["add", "21", "tier.pro.badge: 'Popular · 14-day trial' // 6.81:1"],
      ],
    ],
    [
      "gemini",
      "Confirmed zero copy drift across EN, VI, and JA stages.",
      "7c2d91b4",
      "SHA-256 Verified · Approve Stage",
    ],
    "$0.09 / $5.00",
  ],
  [
    "revops",
    "#revops-triage",
    "RevOps & Support",
    [
      ["claude", "Triager", "online"],
      ["codex", "Runbook", "working"],
      ["gemini", "Policy Gate", "online"],
    ],
    "playbooks/refund-gate.yml",
    "TTL 10m",
    [
      "claude",
      "14:18:04",
      "Isolated duplicate webhook and locked refund playbook.",
      "3 calls · 364ms",
      [
        ["lease.acquire", "refund-gate.yml", "GRANTED · 14ms"],
        ["webhook.inspect", "dodo.payment.succeeded", "dup · 162ms"],
        ["policy.eval", "refund.window <= 14d", "HITL req · 188ms"],
      ],
    ],
    [
      "codex",
      "Added idempotency dedupe key and human approval gate.",
      "Policy lint OK",
      [
        ["del", "14", "auto_refund: true # unguarded"],
        ["add", "14", "dedupe_key: event.dodo_payment_id"],
        ["add", "15", "require_human_approval: true"],
      ],
    ],
    [
      "gemini",
      "Audit ledger sealed. Ready for operator sign-off.",
      "4b8f1e6a",
      "SHA-256 Verified · Approve Rollout",
    ],
    "$0.11 / $5.00",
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
  const [activeId, setActiveId] = useState<ScenarioId>("engineering");
  const [toggles, setToggles] = useState<Record<string, boolean>>({});

  const [id, room, , presence, lease, ttl, e41, e42, e43, spend] =
    SCENARIOS.find((item) => item[0] === activeId) ?? SCENARIOS[0]!;
  const isTraceOpen = Boolean(toggles[`t:${id}`]);
  const isApproved = Boolean(toggles[`a:${id}`]);
  const flip = (key: string) => setToggles((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div aria-label="Interactive multi-agent control room preview" className="k-showcase-shell">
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
              SEQ SYNCED
            </span>
          </div>

          <div
            role="tablist"
            aria-label="Control room scenarios"
            className="flex max-w-full flex-wrap items-center gap-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-0.5"
          >
            {SCENARIOS.map(([sid, , slabel]) => (
              <button
                key={sid}
                type="button"
                role="tab"
                aria-selected={sid === id}
                onClick={() => setActiveId(sid)}
                className={`k-btn-compact rounded-lg px-2.5 py-1 text-[11.5px] font-medium ${
                  sid === id
                    ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                    : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                }`}
              >
                {slabel}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-2.5">
          <div className="flex flex-wrap items-center gap-2">
            {presence.map(([brandId, role, status]) => (
              <div key={role} className="k-presence-chip">
                <AgentBadgeAvatar brandId={brandId} size={24} status={status} />
                <div className="leading-tight">
                  <div className="text-[11.5px] font-semibold text-[var(--k-text)]">
                    {AGENT_BRANDS[brandId].name}
                  </div>
                  <div className="font-mono text-[10px] text-[var(--k-text-muted)]">{role}</div>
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
              LEASED {lease} · {ttl}
            </span>
          </div>
        </div>
      </div>

      <div className="space-y-3 bg-[var(--k-bg)] p-3.5 sm:p-4">
        <EventCard
          brand={e41[0]}
          seq="seq #41"
          summary={e41[2]}
          right={
            <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">{e41[1]} UTC</span>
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
                <span className="truncate">Glass-Box trace · {e41[3]}</span>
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
                {e41[4].map(([tool, target, result]) => (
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
          brand={e42[0]}
          seq="seq #42"
          summary={e42[1]}
          right={
            <span className="k-tone-pill" data-tone="success">
              {e42[2]}
            </span>
          }
        >
          <div translate="no" className="notranslate k-diff-box">
            <div className="k-diff-head">
              <span className="font-medium text-[var(--k-text)]">{lease}</span>
              <span className="inline-flex items-center gap-1 text-[var(--k-cyan-text)]">
                <DeterministicLeaseIcon size={12} />
                LEASED · {ttl}
              </span>
            </div>
            <div
              tabIndex={0}
              aria-label="Inline diff preview"
              className="overflow-x-auto p-1.5 leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
            >
              {e42[3].map(([kind, lineNo, code], idx) => (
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
          brand={e43[0]}
          seq="seq #43"
          summary={e43[1]}
          tone={isApproved ? "success" : "accent"}
          right={
            <span
              translate="no"
              className="notranslate inline-flex items-center gap-1 font-mono text-[10.5px] font-medium text-[var(--k-text-secondary)]"
            >
              <MerkleAuditIcon size={12} className="text-[var(--k-accent)]" />
              sha256:{e43[2]}
            </span>
          }
        >
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              aria-pressed={isApproved}
              onClick={() => flip(`a:${id}`)}
              className={`k-btn-compact px-3.5 py-2 text-[12.5px] ${
                isApproved
                  ? "inline-flex items-center gap-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-surface)] font-semibold text-[var(--k-success)] shadow-[var(--k-shadow-xs)]"
                  : "k-btn-primary"
              }`}
            >
              {isApproved ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Approved · Merged</span>
                </>
              ) : (
                <>
                  <ZeroTrustHitlIcon size={15} />
                  <span>{e43[3]}</span>
                </>
              )}
            </button>
            {isApproved && (
              <button
                type="button"
                onClick={() => flip(`a:${id}`)}
                className="k-btn-secondary k-btn-compact px-2.5 py-1.5 font-mono text-[11px]"
              >
                Reset gate
              </button>
            )}
          </div>
        </EventCard>
      </div>

      <div className="k-showcase-foot">
        <span className="inline-flex items-center gap-1.5">
          <ZeroTrustHitlIcon size={13} className="text-[var(--k-accent)]" />
          Zero self-approval enforced
        </span>
        <span className="inline-flex items-center gap-1.5">
          <FinOpsBreakerIcon size={13} className="text-[var(--k-cyan-text)]" />
          Breaker {spend}
        </span>
      </div>
    </div>
  );
}
