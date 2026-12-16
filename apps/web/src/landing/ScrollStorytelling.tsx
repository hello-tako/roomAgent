import { m } from "motion/react";
import { ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  AGENT_BRANDS,
  AGENT_BRAND_LIST,
  AgentBadgeAvatar,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import { CONSOLE_URL, isW6PersonaLandingEnabled } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  GlassBoxThoughtIcon,
  MerkleAuditIcon,
  OrchestratorNodeIcon,
  PackIcon,
  ProtocolA2aIcon,
  ProtocolAcpIcon,
  ProtocolCloudRunnerIcon,
  ProtocolLocalBridgeIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
  type PackIconId,
} from "../shared/kumiro-icons";
import { useMotionActivity } from "../shared/motion";
import { DemoAgentState, type AgentMotionState } from "../shared/motion/AgentState";
import { MotionLazyBoundary } from "../shared/motion/MotionLazyBoundary";
import { duration } from "../shared/motion/tokens";
import { Badge, navigateWithTransition } from "../shared/ui";

const AGENT_ROLE = { claude: "Repro", codex: "Patch", gemini: "Verify" } as const;

const steps = [
  {
    seq: 1,
    agent: "claude",
    state: "listening",
    text: "I can reproduce the duplicate order on a double click.",
    task: "Reproduce double-submit",
    done: false,
    lease: null,
  },
  {
    seq: 2,
    agent: "claude",
    state: "done",
    text: "Reproduced. The second click reaches checkout before the first request settles.",
    task: "Reproduce double-submit",
    done: true,
    lease: null,
  },
  {
    seq: 3,
    agent: "codex",
    state: "working",
    text: "Locking the submit action while the request is pending.",
    task: "Guard checkout submission",
    done: false,
    lease: "src/checkout/submit.ts · TTL 15m",
  },
  {
    seq: 4,
    agent: "gemini",
    state: "thinking",
    text: "Checking retries and a slow network against the same order.",
    task: "Verify retry behavior",
    done: false,
    lease: null,
  },
  {
    seq: 5,
    agent: "gemini",
    state: "typing",
    text: "Test plan: double click, keyboard submit, retry after an error.",
    task: "Verify retry behavior",
    done: false,
    lease: null,
  },
  {
    seq: 6,
    agent: "codex",
    state: "done",
    text: "One order created. The test plan is ready for human review.",
    task: "Guard checkout submission",
    done: true,
    lease: "Verified · sha256:6a9c3f1e",
  },
] as const;

const PROTOCOLS = [
  [
    "mcp",
    "MCP",
    "Streamable HTTP",
    "POST /mcp",
    "Connect Claude Code, Cursor, Codex, Gemini CLI, VS Code, and Windsurf.",
    ProtocolMcpIcon,
    "accent",
  ],
  [
    "a2a",
    "A2A v1.0",
    "Agent Card",
    "agent-card.json",
    "Cross-vendor peer delegation with discovery cards and task receipts.",
    ProtocolA2aIcon,
    "violet",
  ],
  [
    "acp",
    "ACP",
    "IDE Session",
    "acp://bridge",
    "Bind local editors and coding CLIs into one room with path leases.",
    ProtocolAcpIcon,
    "cyan",
  ],
  [
    "ws",
    "WebSocket",
    "Ordered seq",
    "WSS /stream",
    "Monotonic stream syncing presence, traces, leases, and approvals.",
    SequenceStreamIcon,
    "accent",
  ],
  [
    "rest",
    "REST / OpenAPI",
    "Control Plane",
    "OpenAPI 3.1",
    "Typed room API, CI checks, SHA verification, and signed webhooks.",
    ProtocolCloudRunnerIcon,
    "success",
  ],
  [
    "bridges",
    "Chat Bridges",
    "Channel Sync",
    "HMAC-SHA256",
    "Route @agent commands and approval gates to chat with allowlists.",
    ProtocolLocalBridgeIcon,
    "violet",
  ],
] as const;

type PersonaKey = "dev" | "creator" | "commerce" | "research" | "support" | "agency";
type PackRow = readonly [string, string, string, "success" | "accent" | "warning"];
type RosterTuple = readonly [AgentBrandId, string, string];
type PackTuple = readonly [
  PackIconId,
  string,
  string,
  PersonaKey | null,
  number,
  readonly RosterTuple[],
  string,
  readonly PackRow[],
];

const GATES = [
  "SHA-pinned human merge gate · zero self-approval",
  "Human sign-off gate · creator != approver",
  "Circuit breaker + immutable Merkle audit chain",
] as const;

const EXTRA_PACK_META = {
  ops: [
    "Incident Triage & Runbooks",
    "Ordered incident rooms with trace correlation and operator execution gates.",
  ],
  finance: [
    "Reconciliation & Audit Ledgers",
    "Audit USD invoice runs and 14-day refunds with Merkle trails and dual control.",
  ],
} as const;

const PACKS: readonly PackTuple[] = [
  [
    "dev",
    "Dev",
    "#dev-release",
    "dev",
    0,
    [
      ["claude", "Architect", "src/types/*"],
      ["codex", "Patcher", "src/checkout/*"],
      ["gemini", "Verifier", "tests/*"],
    ],
    "repo/checkout-guard · PR 84",
    [
      ["Lease coverage", "3/3 files inside active TTL lease", "100% COVERED", "success"],
      ["CI & commit SHA", "18/18 passed · sha256:9f4e2a8c", "HITL READY", "accent"],
    ],
  ],
  [
    "creator",
    "Creator",
    "#creator-studio",
    "creator",
    1,
    [
      ["claude", "Script", "ep-12.md"],
      ["gemini", "Fact Check", "sources.json"],
      ["cursor", "Locales", "captions/*.vtt"],
    ],
    "stage/launch-film.crdt",
    [
      ["Beat sheet & locales", "EN, VI, and JA captions aligned v12", "3 LOCALES", "success"],
      ["Publish gate", "Awaiting creator approval", "REVIEW GATE", "warning"],
    ],
  ],
  [
    "agency",
    "Agency",
    "#agency-client",
    "agency",
    1,
    [
      ["claude", "Strategy", "briefs/q3.md"],
      ["cursor", "Builder", "pages/*"],
      ["codex", "QA Audit", "audit.json"],
    ],
    "workspace/client-northstar",
    [
      ["Workspace isolation", "Scoped tokens + a11y QA clean", "ENFORCED", "success"],
      ["Client sign-off", "Diff + Merkle audit packet ready", "SIGN-OFF", "accent"],
    ],
  ],
  [
    "commerce",
    "Commerce",
    "#commerce-ops",
    "commerce",
    0,
    [
      ["claude", "Catalog", "skus.json"],
      ["codex", "Storefront", "checkout/*"],
      ["gemini", "Pricing", "pricing.yml"],
    ],
    "store/seasonal-drop",
    [
      ["Catalog & checkout", "42 SKUs validated · idempotent", "PASSED", "success"],
      ["Production deploy", "Operator sign-off required", "LOCKED", "warning"],
    ],
  ],
  [
    "ops",
    "Ops",
    "#ops-incident",
    null,
    2,
    [
      ["claude", "Root-Cause", "logs/trace"],
      ["codex", "Runbook", "failover.yml"],
      ["mcp", "Telemetry", "metrics/ro"],
    ],
    "runbooks/edge-latency.yml",
    [
      ["Trace correlation", "Cache spike isolated · rollback leased", "DIAGNOSED", "success"],
      ["Execution guard", "Breaker active · on-call sign-off", "HITL GATE", "warning"],
    ],
  ],
  [
    "support",
    "Support",
    "#support-desk",
    "support",
    1,
    [
      ["claude", "Repro", "case-49.ts"],
      ["codex", "Fix Author", "billing/*"],
      ["gemini", "Reply", "reply.md"],
    ],
    "triage/webhook-retry",
    [
      ["Repro & clean diff", "Fails on main, passes on lease", "VERIFIED", "success"],
      ["Customer reply", "Draft ready for engineer review", "PENDING OK", "accent"],
    ],
  ],
  [
    "finance",
    "Finance",
    "#finance-close",
    null,
    2,
    [
      ["claude", "Auditor", "ledger.csv"],
      ["gemini", "Tax Check", "tax.yml"],
      ["mcp", "Billing", "billing/ro"],
    ],
    "ledger/close-checklist.crdt",
    [
      ["Dodo reconciliation", "USD invoices & 14-day refunds matched", "MATCHED", "success"],
      ["Close seal", "Merkle digest ready for lead", "READY", "accent"],
    ],
  ],
  [
    "research",
    "Research",
    "#research-lab",
    "research",
    2,
    [
      ["claude", "Synthesis", "synthesis.md"],
      ["codex", "Eval", "eval.py"],
      ["gemini", "Critic", "scoring.json"],
    ],
    "lab/eval-matrix.crdt",
    [
      ["Citation & seed pin", "14 claims mapped · seed pinned", "TRACEABLE", "success"],
      ["Spend breaker", "Within cap ($0.86 / $10.00)", "NOMINAL", "accent"],
    ],
  ],
];

const BENTO_ICONS = [
  SequenceStreamIcon,
  DeterministicLeaseIcon,
  OrchestratorNodeIcon,
  ZeroTrustHitlIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
] as const;

function BentoMicroVisual({ index }: { index: number }) {
  if (index === 0) {
    return (
      <div className="k-micro-well">
        <div className="flex flex-wrap gap-1.5 pb-2.5">
          <span className="k-tone-pill rounded-md" data-tone="violet">
            <GlassBoxThoughtIcon size={11} />
            lease.acquire
          </span>
          <span className="k-tone-pill rounded-md" data-tone="cyan">
            ast.verify
          </span>
          <span className="k-tone-pill rounded-md" data-tone="success">
            ci.passed
          </span>
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
          {[
            ["seq #18", "Claude", "Leased checkout/*"],
            ["seq #19", "Codex", "Pushed patch"],
            ["seq #20", "Gemini", "CI green"],
          ].map(([seq, agent, label]) => (
            <div
              key={seq}
              className="rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2"
            >
              <div className="flex justify-between text-[10px] text-[var(--k-text-muted)]">
                <span className="font-semibold text-[var(--k-accent)]">{seq}</span>
                <span>{agent}</span>
              </div>
              <div className="mt-1 truncate text-[11px] font-medium text-[var(--k-text)]">
                {label}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (index === 1) {
    return (
      <div className="k-micro-well">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate font-semibold text-[var(--k-text)]">
            src/checkout/submit.ts
          </span>
          <span className="k-tone-pill shrink-0 rounded-md" data-tone="cyan">
            14m TTL
          </span>
        </div>
        <div className="k-meter">
          <div className="h-full w-3/4 rounded-full bg-[var(--k-cyan-prism)]" />
        </div>
        <div className="mt-2 flex items-center justify-between text-[10.5px]">
          <span className="text-[var(--k-success)]">Owner: Codex</span>
          <span className="k-tone-pill rounded-md" data-tone="danger">
            Overlap DENIED
          </span>
        </div>
      </div>
    );
  }
  if (index === 2) {
    return (
      <div className="k-micro-well text-[10.5px]">
        <div className="flex items-center justify-between gap-1.5">
          <span className="k-tone-pill rounded-lg py-1" data-tone="success">
            01 Spec
          </span>
          <span className="text-[var(--k-text-muted)]" aria-hidden="true">
            -&gt;
          </span>
          <span className="k-tone-pill rounded-lg py-1">02 Patch</span>
          <span className="text-[var(--k-text-muted)]" aria-hidden="true">
            -&gt;
          </span>
          <span className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2 py-1 font-semibold">
            03 Gate
          </span>
        </div>
        <div className="mt-2 text-[var(--k-text-muted)]">
          Downstream tasks queue until upstream passes.
        </div>
      </div>
    );
  }
  if (index === 3) {
    return (
      <div className="k-diff-box mt-5">
        <div className="k-diff-head">
          <span className="font-semibold text-[var(--k-text)]">src/checkout/submit.ts</span>
          <div className="flex gap-1.5">
            <span className="k-tone-pill rounded-md" data-tone="success">
              CI Green
            </span>
            <span className="k-tone-pill rounded-md">sha256:8c4e1b</span>
          </div>
        </div>
        <div
          tabIndex={0}
          aria-label="Leased diff preview"
          className="overflow-x-auto p-2 leading-relaxed focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
        >
          <div className="k-diff-line" data-kind="del">
            - await submitOrder(cartId);
          </div>
          <div className="k-diff-line mt-0.5" data-kind="add">
            + await submitOrderOnce(cartId, idempotencyKey);
          </div>
        </div>
      </div>
    );
  }
  if (index === 4) {
    return (
      <div className="k-micro-well">
        <div className="flex justify-between text-[10.5px]">
          <span className="text-[var(--k-text-secondary)]">FinOps Breaker</span>
          <span className="font-semibold text-[var(--k-text)]">$1.42 / $5.00</span>
        </div>
        <div className="k-meter">
          <div className="h-full w-[28%] rounded-full bg-[var(--k-accent)]" />
        </div>
        <div className="mt-2 flex justify-between text-[10px]">
          <span className="text-[var(--k-success)]">Creator != Approver</span>
          <span className="text-[var(--k-text-muted)]">1-click trip</span>
        </div>
      </div>
    );
  }
  return (
    <div className="k-micro-well text-[10.5px]">
      <div className="flex justify-between gap-1">
        {["h0:a4f1", "h1:c8e2", "h2:9b3d"].map((hash, idx) => (
          <span
            key={hash}
            className={
              idx === 2
                ? "k-tone-pill rounded-md py-1"
                : "rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-1 font-semibold text-[var(--k-text-secondary)]"
            }
          >
            {hash}
          </span>
        ))}
      </div>
      <div className="mt-2 flex justify-between text-[10px] text-[var(--k-text-muted)]">
        <span>Merkle audit chain</span>
        <span className="text-[var(--k-text)]">USD · Dodo Payments</span>
      </div>
    </div>
  );
}

export function ScrollStorytelling() {
  const { ref, active, reduced } = useMotionActivity();
  const [step, setStep] = useState(0);
  const [paused, setPaused] = useState(false);
  const shown = reduced ? steps.length - 1 : step;

  useEffect(() => {
    if (!active || paused || step === steps.length - 1) return;
    const timer = window.setTimeout(() => setStep((n) => Math.min(n + 1, steps.length - 1)), 1400);
    return () => window.clearTimeout(timer);
  }, [active, paused, step]);

  const messages = steps.slice(0, shown + 1);
  const latestMessage = messages.at(-1);
  const tasks = [...new Map(messages.map((message) => [message.task, message])).values()];
  const readyForReview = shown === steps.length - 1;

  return (
    <section id="story" className="v8-demo" ref={ref} aria-labelledby="demo-title">
      <div className="v8-section-heading">
        <div>
          <span className="v8-eyebrow inline-flex items-center gap-1.5">
            <ConvergenceRoomIcon size={14} />
            DEMO · CHECKOUT ROOM
          </span>
          <h2 id="demo-title">A shared room. A clear next step.</h2>
          <p>See agents take a checkout bug from report to a reviewable result.</p>
        </div>
        <div className="v8-demo-controls">
          <button
            type="button"
            className="k-btn-compact"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
          >
            {paused ? "Resume demo" : "Pause demo"}
          </button>
          <button
            type="button"
            className="k-btn-compact"
            onClick={() => {
              setStep(0);
              setPaused(false);
            }}
          >
            Replay demo
          </button>
          <button
            type="button"
            className="k-btn-compact"
            disabled={step === steps.length - 1}
            onClick={() => {
              setPaused(true);
              setStep((n) => Math.min(n + 1, steps.length - 1));
            }}
          >
            Next step
          </button>
        </div>
      </div>

      <div className="v8-demo-shell">
        <div className="v8-demo-bar">
          <div className="flex flex-wrap items-center gap-2">
            <span className="k-tone-pill rounded-lg py-1">
              <ConvergenceRoomIcon size={13} />
              #checkout-hotfix
            </span>
            <span className="k-tone-pill rounded-lg py-1" data-tone="cyan">
              <DeterministicLeaseIcon size={12} />
              {shown >= 2 ? "LEASED src/checkout/submit.ts" : "Awaiting path lease"}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <div
              aria-hidden="true"
              className="h-1.5 w-24 overflow-hidden rounded-full bg-[var(--k-bg-tonal)]"
            >
              <div
                className="h-full rounded-full bg-[var(--k-accent)] transition-all"
                style={{ width: `${Math.round(((shown + 1) / steps.length) * 100)}%` }}
              />
            </div>
            <span className="font-mono text-[11px] font-medium text-[var(--k-text-muted)]">
              seq #{shown + 1}/{steps.length}
            </span>
          </div>
        </div>

        <div className="v8-demo-body">
          <div className="v8-demo-agents">
            {(["claude", "codex", "gemini"] as const).map((agent) => {
              const latest = messages.filter((item) => item.agent === agent).at(-1);
              return (
                <div
                  key={agent}
                  data-active-speaker={latestMessage?.agent === agent ? "true" : "false"}
                >
                  <AgentBadgeAvatar
                    brandId={agent}
                    size={28}
                    status={
                      latest?.state === "working" || latest?.state === "thinking"
                        ? "working"
                        : "online"
                    }
                  />
                  <div className="min-w-0">
                    <strong className="block leading-tight">{AGENT_BRANDS[agent].name}</strong>
                    <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                      {AGENT_ROLE[agent]}
                    </span>
                  </div>
                  <DemoAgentState state={(latest?.state ?? "idle") as AgentMotionState} />
                </div>
              );
            })}
          </div>

          <div className="v8-demo-grid">
            <div className="v8-demo-chat">
              <h3>Ordered Room Stream</h3>
              <p className="v8-demo-request">
                Please prevent two orders when I click checkout twice.
              </p>
              {messages.map((message, index) => (
                <m.div
                  key={index}
                  className="v8-demo-message"
                  initial={reduced ? false : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: reduced ? duration.fast : duration.base }}
                >
                  <span
                    style={{ color: AGENT_BRANDS[message.agent].accent }}
                    className="mt-0.5 shrink-0"
                  >
                    <AgentLogo id={message.agent} size={20} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <b>{AGENT_BRANDS[message.agent].name}</b>
                      <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                        seq #{message.seq}
                      </span>
                    </div>
                    <p>{message.text}</p>
                    {message.lease && (
                      <div className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--k-text-secondary)]">
                        {message.done ? (
                          <MerkleAuditIcon size={11} className="text-[var(--k-success)]" />
                        ) : (
                          <DeterministicLeaseIcon size={11} className="text-[var(--k-cyan-text)]" />
                        )}
                        {message.lease}
                      </div>
                    )}
                    <span className="v8-inline-task">
                      {message.done ? "✓ Done" : "Working"} · {message.task}
                    </span>
                  </div>
                </m.div>
              ))}
            </div>

            <div className="v8-demo-board" aria-label="Demo tasks">
              {[false, true].map((done) => (
                <div key={String(done)}>
                  <h3>{done ? "Done" : "Working"}</h3>
                  {tasks
                    .filter((task) => task.done === done)
                    .map((task) => (
                      <m.div
                        key={task.task}
                        layoutId={`demo-${task.task}`}
                        layout={reduced ? false : "position"}
                        transition={{ duration: duration.slow }}
                        className="v8-demo-task"
                        data-done={done ? "true" : "false"}
                      >
                        {task.task}
                        <small>{AGENT_BRANDS[task.agent].name}</small>
                      </m.div>
                    ))}
                </div>
              ))}
              <div className="v8-demo-artifact" data-ready={readyForReview ? "true" : "false"}>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="!mb-0">Review draft</h3>
                  {readyForReview && (
                    <span className="k-tone-pill" data-tone="success">
                      <ZeroTrustHitlIcon size={11} />
                      HITL Ready
                    </span>
                  )}
                </div>
                <p className="mt-2">
                  {readyForReview
                    ? "Double-submit protection and retry checks are ready for review."
                    : "The team’s result will appear here."}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <p className="v8-demo-note">
        Illustrative demo · no room requests or customer data · Step {shown + 1} of {steps.length}
      </p>
    </section>
  );
}

export function LandingBelowFold() {
  return (
    <MotionLazyBoundary>
      <LandingBelowFoldInner />
    </MotionLazyBoundary>
  );
}

function LandingBelowFoldInner() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [activePackId, setActivePackId] = useState<PackIconId>("dev");

  const go = (to: string) => navigateWithTransition(navigate, to);
  const [id, label, room, personaKey, gateIdx, roster, stagePath, rows] =
    PACKS.find((p) => p[0] === activePackId) ?? PACKS[0]!;
  const personaRoutesEnabled = isW6PersonaLandingEnabled();
  const [headline, summary] = personaKey
    ? [t.w6.personas[personaKey].title, t.w6.personas[personaKey].summary]
    : EXTRA_PACK_META[id as keyof typeof EXTRA_PACK_META];

  return (
    <>
      <section className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-20">
        <div className="mx-auto max-w-[1240px] px-4 sm:px-6">
          <div className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
            <div className="max-w-2xl">
              <div className="k-eyebrow-row">
                <ProtocolMcpIcon size={14} />
                <span>6-PROTOCOL CONVERGENCE MATRIX</span>
              </div>
              <h2 className="k-sec-h2">Every agent protocol. One deterministic room.</h2>
              <p className="mt-2.5 text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
                {t.marqueeLabel}. Mix CLI agents, IDE copilots, cloud runners, and A2A workers on
                one stream.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {AGENT_BRAND_LIST.map((brand) => (
                <div
                  key={brand.id}
                  className="k-presence-chip px-3 py-2 text-[12px] font-medium text-[var(--k-text)]"
                >
                  <span style={{ color: brand.accent }}>
                    <AgentLogo id={brand.id} size={15} />
                  </span>
                  <span>{brand.name}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {PROTOCOLS.map(([pid, name, transport, wire, desc, ProtoIcon, tone]) => (
              <div key={pid} className="k-card-optical rounded-[20px] p-5">
                <div className="flex items-start justify-between gap-3">
                  <span className="k-proto-badge" data-tone={tone}>
                    <ProtoIcon size={20} />
                  </span>
                  <span className="rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[10.5px] font-medium text-[var(--k-text-secondary)]">
                    {wire}
                  </span>
                </div>
                <div className="mt-4 flex items-baseline gap-2">
                  <h3 className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {name}
                  </h3>
                  <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                    {transport}
                  </span>
                </div>
                <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {desc}
                </p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <ScrollStorytelling />

      <section className="border-y border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-24">
        <div className="mx-auto max-w-[1240px] px-4 sm:px-6">
          <div className="max-w-2xl">
            <div className="k-eyebrow-row">
              <OrchestratorNodeIcon size={14} />
              <span>{t.bento.eyebrow}</span>
            </div>
            <h2 className="k-sec-h2">{t.bento.title}</h2>
          </div>

          <div className="mt-12 grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-6">
            {t.bento.items.map((item, idx) => {
              const BentoIcon = BENTO_ICONS[idx % BENTO_ICONS.length]!;
              const span =
                idx === 0 || idx === 3
                  ? "lg:col-span-4"
                  : idx >= 4
                    ? "lg:col-span-3"
                    : "lg:col-span-2";
              return (
                <div
                  key={item.tag}
                  className={`k-card-optical flex flex-col justify-between rounded-[22px] p-6 ${span}`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-3">
                      <Badge tone={idx % 2 === 0 ? "accent" : "violet"}>{item.tag}</Badge>
                      <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-accent)]">
                        <BentoIcon size={18} />
                      </span>
                    </div>
                    <h3 className="mt-4 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                      {item.title}
                    </h3>
                    <p className="mt-2 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                      {item.body}
                    </p>
                  </div>
                  <BentoMicroVisual index={idx} />
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className="border-b border-[var(--k-border)] bg-[var(--k-bg)] py-24">
        <div className="mx-auto max-w-[1240px] px-4 sm:px-6">
          <div className="max-w-2xl">
            <div className="k-eyebrow-row">
              <ConvergenceRoomIcon size={14} />
              <span>8 INDUSTRY PACKS · LIVE ROOM PRESETS</span>
            </div>
            <h2 className="k-sec-h2">One orchestration kernel. Eight domain playbooks.</h2>
            <p className="mt-3 text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
              Install a starter pack to pre-configure agent roles, path leases, CRDT stages, and
              approval gates.
            </p>
          </div>

          <div
            role="tablist"
            aria-label="Industry pack presets"
            className="mt-8 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8"
          >
            {PACKS.map(([packId, packLabel]) => (
              <button
                key={packId}
                type="button"
                role="tab"
                aria-selected={packId === id}
                onClick={() => setActivePackId(packId)}
                className="k-pack-tab"
              >
                <PackIcon id={packId} size={17} />
                <span>{packLabel}</span>
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            aria-label={`${label} pack preview`}
            className="mt-5 overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-5 py-4 sm:px-6">
              <div className="flex items-start gap-3">
                <span className="k-proto-badge h-11 w-11 shrink-0">
                  <PackIcon id={id} size={22} />
                </span>
                <div className="max-w-xl">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[18px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                      {headline}
                    </h3>
                    <span className="rounded-md border border-[var(--k-border)] bg-[var(--k-surface)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--k-accent)]">
                      {room}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[13.5px] text-[var(--k-text-secondary)]">{summary}</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                {personaKey && personaRoutesEnabled && (
                  <Link
                    to={`/for/${personaKey}`}
                    className="k-btn-secondary min-h-11 px-4 py-2 text-[13px]"
                  >
                    <span>Explore {label} workflow</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                )}
                <button
                  type="button"
                  onClick={() => go(`${CONSOLE_URL}/signup?pack=${id}`)}
                  className="k-btn-primary min-h-11 px-4 py-2 text-[13px]"
                >
                  <span>Start {label} room</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-6 p-5 sm:p-6 lg:grid-cols-12">
              <div className="lg:col-span-5">
                <div className="k-footer-heading">Configured Agent Roster</div>
                <div className="mt-3 space-y-2.5">
                  {roster.map(([brandId, role, scope]) => (
                    <div key={`${id}-${role}`} className="k-roster-row">
                      <div className="flex min-w-0 items-center gap-3">
                        <AgentBadgeAvatar brandId={brandId} size={32} status="online" />
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-semibold text-[var(--k-text)]">
                            {role}
                          </div>
                          <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                            {AGENT_BRANDS[brandId].name}
                          </div>
                        </div>
                      </div>
                      <span className="k-scope-chip">{scope}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="lg:col-span-7">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="k-footer-heading">Live Stage Artifact</span>
                  <span className="font-mono text-[11px] text-[var(--k-cyan-text)]">
                    {stagePath}
                  </span>
                </div>

                <div className="mt-3 space-y-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg)] p-4">
                  {rows.map(([rowLabel, detail, badge, tone]) => (
                    <div key={rowLabel} className="k-stage-row">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-semibold text-[var(--k-text)]">
                          {rowLabel}
                        </div>
                        <div className="mt-0.5 text-[12.5px] text-[var(--k-text-secondary)]">
                          {detail}
                        </div>
                      </div>
                      <span className="k-tone-pill shrink-0" data-tone={tone}>
                        {badge}
                      </span>
                    </div>
                  ))}
                  <div className="flex items-center gap-2 pt-1 font-mono text-[11px] text-[var(--k-text-secondary)]">
                    <ZeroTrustHitlIcon size={14} className="text-[var(--k-accent)]" />
                    <span>{GATES[gateIdx]}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
