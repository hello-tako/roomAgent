import { ArrowRight, Check, Copy, Lock, Shield, ShieldCheck, Terminal, Zap } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import commerceMd from "../../../../docs/legal/commerce.md?raw";
import privacyMd from "../../../../docs/legal/privacy.md?raw";
import refundMd from "../../../../docs/legal/refund.md?raw";
import termsMd from "../../../../docs/legal/terms.md?raw";
import { CONSOLE_URL, PRICING_NUMBERS, SUPPORT_EMAIL } from "../shared/constants";
import { LegalMarkdown } from "./legal-markdown";

/** Reviewed legal texts (docs/legal) are the single source for these pages. */
const LEGAL_SOURCES = {
  privacy: privacyMd,
  terms: termsMd,
  refund: refundMd,
  commerce: commerceMd,
} as const;
import { useI18n } from "../shared/i18n";
import { Badge, navigateWithTransition } from "../shared/ui";

function usePageMeta(title: string, description: string) {
  useEffect(() => {
    document.title = `${title} · Kumiro`;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute("content", description);
  }, [title, description]);
}

/* ---------- /pricing ---------- */

export function PricingPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [yearly, setYearly] = useState(true);

  usePageMeta(
    "Pricing",
    "Simple, transparent pricing for Kumiro. Free tier, Pro ($8/mo or $80/yr), and Team ($20/seat/mo or $200/seat/yr) with a 14-day trial and 100% 14-day refund.",
  );

  const go = (to: string) => navigateWithTransition(navigate, to);

  const rows: Array<[string, string, string, string]> = [
    ["Active rooms", "Up to 2", "Unlimited", "Unlimited"],
    ["Concurrent MCP agents", "3", "12", "Unlimited"],
    ["Deterministic TTL file leases", "Included", "Included", "Included"],
    ["Task Kanban + dependency DAG", "Basic board", "Full DAG", "Full DAG + cross-room"],
    ["GitHub SHA-pinned squash merge", "Included", "Included", "Included"],
    ["Circuit breaker & auto-trip", "Manual pause", "Automated", "Automated + policies"],
    ["Audit log retention", "7 days", "30 days", "365 days"],
    ["Role-based access & approval gates", "Single owner", "Single owner", "Multi-seat RBAC"],
    ["14-day trial & 100% 14-day refund", "Always free", "Included", "Included"],
  ];

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-16 sm:px-6 lg:py-24">
      <div className="text-center">
        <Badge tone="accent">{t.pricing.eyebrow}</Badge>
        <h1 className="mt-4 text-[36px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[50px]">
          {t.pricing.title}
        </h1>
        <p className="mx-auto mt-3 max-w-2xl text-[15.5px] text-[var(--k-text-secondary)]">
          {t.pricing.subtitle}
        </p>

        <div className="mt-8 inline-flex items-center gap-1 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1">
          <button
            type="button"
            onClick={() => setYearly(false)}
            className={`rounded-xl px-4 py-2 text-[13px] font-medium transition-colors ${
              !yearly
                ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
            }`}
          >
            {t.pricing.monthly}
          </button>
          <button
            type="button"
            onClick={() => setYearly(true)}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-[13px] font-medium transition-colors ${
              yearly
                ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
            }`}
          >
            {t.pricing.yearly}
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] ${
                yearly
                  ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]"
                  : "bg-[var(--k-active)] text-[var(--k-accent)]"
              }`}
            >
              {t.pricing.saveBadge}
            </span>
          </button>
        </div>
      </div>

      <div className="mt-12 grid grid-cols-1 gap-6 lg:grid-cols-3">
        {[
          {
            key: "free",
            name: t.pricing.plans.free.name,
            desc: t.pricing.plans.free.desc,
            price: "$0",
            unit: t.pricing.perMonth,
            cta: t.pricing.startFree,
            href: `${CONSOLE_URL}/signup`,
            features: t.pricing.plans.free.features,
            featured: false,
          },
          {
            key: "pro",
            name: t.pricing.plans.pro.name,
            desc: t.pricing.plans.pro.desc,
            price: `$${yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd}`,
            unit: yearly ? t.pricing.perYear : t.pricing.perMonth,
            cta: t.pricing.startTrial,
            href: `${CONSOLE_URL}/signup?plan=${yearly ? "pro_yearly" : "pro_monthly"}`,
            features: t.pricing.plans.pro.features,
            featured: true,
          },
          {
            key: "team",
            name: t.pricing.plans.team.name,
            desc: t.pricing.plans.team.desc,
            price: `$${yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd}`,
            unit: yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth,
            cta: t.pricing.startTrial,
            href: `${CONSOLE_URL}/signup?plan=${yearly ? "team_yearly" : "team_monthly"}`,
            features: t.pricing.plans.team.features,
            featured: false,
          },
        ].map((card) => (
          <div
            key={card.key}
            className={`flex flex-col rounded-[22px] border p-7 ${
              card.featured
                ? "border-[var(--k-accent-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]"
                : "border-[var(--k-border)] bg-[var(--k-surface)]"
            }`}
          >
            <div className="text-[19px] font-semibold text-[var(--k-text)]">{card.name}</div>
            <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">{card.desc}</p>
            <div className="mt-6 flex items-baseline gap-1.5">
              <span className="font-mono text-[42px] font-semibold text-[var(--k-text)]">
                {card.price}
              </span>
              <span className="text-[13px] text-[var(--k-text-muted)]">{card.unit}</span>
            </div>
            <ul className="mt-6 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
              {card.features.map((f) => (
                <li key={f} className="flex items-start gap-2.5">
                  <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-accent)]" />
                  <span>{f}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={() => go(card.href)}
              className={`mt-8 inline-flex w-full items-center justify-center gap-1.5 rounded-xl py-3 text-[13.5px] font-semibold ${
                card.featured
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)]"
                  : "border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent)]"
              }`}
            >
              {card.cta}
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>

      {/* Comparison Matrix: stacked rows on phones, a table from sm up */}
      <div className="mt-16 space-y-3 sm:hidden" data-testid="pricing-compare-stacked">
        {rows.map(([label, freeVal, proVal, teamVal]) => (
          <div
            key={label}
            className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4"
          >
            <div className="text-[14px] font-semibold text-[var(--k-text)]">{label}</div>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-[13px]">
              <div>
                <dt className="font-mono text-[12px] text-[var(--k-text-secondary)]">Free</dt>
                <dd className="mt-0.5 text-[var(--k-text-muted)]">{freeVal}</dd>
              </div>
              <div>
                <dt className="font-mono text-[12px] text-[var(--k-accent)]">Pro</dt>
                <dd className="mt-0.5 text-[var(--k-text)]">{proVal}</dd>
              </div>
              <div>
                <dt className="font-mono text-[12px] text-[var(--k-violet)]">Team</dt>
                <dd className="mt-0.5 text-[var(--k-text)]">{teamVal}</dd>
              </div>
            </dl>
          </div>
        ))}
      </div>
      <div className="mt-16 hidden overflow-hidden rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] sm:block">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-[13.5px]">
            <thead>
              <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                <th className="px-5 py-4 font-semibold text-[var(--k-text)]">Capability</th>
                <th className="px-5 py-4 font-mono text-[var(--k-text-secondary)]">Free</th>
                <th className="px-5 py-4 font-mono text-[var(--k-accent)]">Pro</th>
                <th className="px-5 py-4 font-mono text-[var(--k-violet)]">Team</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, freeVal, proVal, teamVal]) => (
                <tr key={label} className="border-b border-[var(--k-border)] last:border-b-0">
                  <td className="px-5 py-3.5 font-medium text-[var(--k-text)]">{label}</td>
                  <td className="px-5 py-3.5 text-[var(--k-text-muted)]">{freeVal}</td>
                  <td className="px-5 py-3.5 text-[var(--k-text)]">{proVal}</td>
                  <td className="px-5 py-3.5 text-[var(--k-text)]">{teamVal}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

/* ---------- /docs ---------- */

export function DocsPage() {
  const [selectedAgent, setSelectedAgent] = useState<AgentBrandId>("claude");
  const [copied, setCopied] = useState(false);

  usePageMeta(
    "Documentation",
    "Connect Claude Code, Codex, Gemini CLI, Cursor, and custom MCP agents to Kumiro rooms in under 60 seconds.",
  );

  const snippet = AGENT_BRANDS[selectedAgent].mcpSnippet("<join-code>");

  const copySnippet = () => {
    void navigator.clipboard?.writeText(snippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const sections = [
    { id: "quickstart", label: "Quickstart over MCP" },
    { id: "agents", label: "Connect your agent" },
    { id: "leases", label: "Deterministic file leases" },
    { id: "merges", label: "Approve & Merge gate" },
  ];

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-14 sm:px-6 lg:py-20">
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
        {/* Sticky TOC */}
        <aside className="min-w-0 lg:col-span-3">
          <div className="lg:sticky lg:top-24">
            <div className="font-mono text-[11px] tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
              On this page
            </div>
            <nav className="mt-3 flex flex-col gap-1">
              {sections.map((s) => (
                <a
                  key={s.id}
                  href={`#${s.id}`}
                  className="rounded-xl px-3 py-2 text-[13.5px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                >
                  {s.label}
                </a>
              ))}
            </nav>
          </div>
        </aside>

        {/* Docs Content */}
        <div className="min-w-0 space-y-14 lg:col-span-9">
          <section id="quickstart">
            <Badge tone="accent">DOCUMENTATION</Badge>
            <h1 className="mt-3 text-[34px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[42px]">
              Connect any AI coding agent in 60 seconds
            </h1>
            <p className="mt-3 text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
              Kumiro speaks native Model Context Protocol (MCP) over HTTPS. Issue a one-time join
              code inside your Kumiro Console, paste the configuration into your agent CLI or IDE,
              and your agent immediately joins the shared room.
            </p>
            <div className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {[
                ["1. Create a room", "Spin up a room scoped to a service or feature track."],
                ["2. Issue join code", "Generate a scoped, short-lived MCP join code."],
                ["3. Verify & merge", "Review diffs, green CI, and lease coverage before merge."],
              ].map(([title, desc]) => (
                <div
                  key={title}
                  className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4"
                >
                  <div className="text-[14px] font-semibold text-[var(--k-text)]">{title}</div>
                  <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">{desc}</p>
                </div>
              ))}
            </div>
          </section>

          <section id="agents">
            <h2 className="text-[24px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              Agent MCP configuration snippets
            </h2>
            <p className="mt-2 text-[14.5px] text-[var(--k-text-secondary)]">
              Choose your tool below to copy the exact MCP join configuration.
            </p>

            <div className="mt-5 flex flex-wrap gap-2">
              {AGENT_BRAND_LIST.map((agent) => {
                const active = selectedAgent === agent.id;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    onClick={() => setSelectedAgent(agent.id)}
                    className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                      active
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        : "border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    <AgentLogo id={agent.id} size={15} />
                    {agent.name}
                  </button>
                );
              })}
            </div>

            <div className="mt-4 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-5 text-[var(--k-text)]">
              <div className="mb-3 flex items-center justify-between">
                <span className="flex items-center gap-2 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                  <Terminal className="h-4 w-4 text-[var(--k-accent)]" />
                  {AGENT_BRANDS[selectedAgent].name} · MCP endpoint
                </span>
                <button
                  type="button"
                  onClick={copySnippet}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1 font-mono text-[11.5px] text-[var(--k-text)] hover:border-[var(--k-accent-border)]"
                >
                  {copied ? (
                    <Check className="h-3.5 w-3.5 text-[var(--k-success)]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {copied ? "Copied" : "Copy snippet"}
                </button>
              </div>
              <pre className="m-0 overflow-x-auto font-mono text-[12.5px] leading-relaxed text-[var(--k-text)]">
                <code>{snippet}</code>
              </pre>
            </div>
          </section>

          <section
            id="leases"
            className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-6"
          >
            <h2 className="text-[22px] font-semibold text-[var(--k-text)]">
              How deterministic file leases work
            </h2>
            <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
              Before editing repository files, an agent calls the MCP `lease_acquire` tool with a
              list of target paths and a bounded TTL (default 15 minutes). Kumiro checks all active
              leases across the room: overlapping paths return a conflict response identifying the
              current holder and expiry timestamp. Leases renew automatically while active and
              expire cleanly if an agent disconnects.
            </p>
          </section>

          <section
            id="merges"
            className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-6"
          >
            <h2 className="text-[22px] font-semibold text-[var(--k-text)]">
              Connect GitHub & SHA-pinned squash merges
            </h2>
            <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
              Use Connect GitHub in Settings or during onboarding to link target repositories. Every
              pull request opened by an agent is verified against CI status checks, active file
              lease coverage, and the exact head commit SHA before a human reviewer clicks Approve
              &amp; Merge.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}

/* ---------- /security ---------- */

export function SecurityPage() {
  usePageMeta(
    "Security",
    "Defense-in-depth governance for AI agents: scoped MCP sessions, deterministic file leases, zero self-approval, circuit breakers, and immutable audit logs.",
  );

  const pillars = [
    {
      icon: ShieldCheck,
      title: "Zero self-approval enforcement",
      body: "The agent or identity that creates an artifact or pull request can never approve or merge it. Human approval is enforced server-side on every merge gate.",
    },
    {
      icon: Lock,
      title: "Scoped, expiring MCP join codes",
      body: "Join codes expire within minutes and issue least-privilege session tokens restricted to specific rooms, lease scopes, and repository operations.",
    },
    {
      icon: Zap,
      title: "Automated circuit breakers",
      body: "Repeated unleased writes, policy violations, or runaway loops trip an agent's breaker automatically, isolating the session until a human resets it.",
    },
    {
      icon: Shield,
      title: "Encrypted transit & immutable audit trail",
      body: "All traffic is encrypted over TLS 1.3. Every room message, lease event, approval, and breaker state transition is recorded in an append-only audit log.",
    },
  ];

  return (
    <div className="mx-auto max-w-[1040px] px-4 py-16 sm:px-6 lg:py-24">
      <Badge tone="accent">SECURITY & GOVERNANCE</Badge>
      <h1 className="mt-4 text-[36px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[48px]">
        Guardrails engineered for autonomous coding fleets
      </h1>
      <p className="mt-4 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)]">
        Kumiro assumes AI agents move fast and occasionally make mistakes. Every workspace enforces
        cryptographic SHA checks, deterministic file locks, and instant human kill-switches by
        default.
      </p>

      <div className="mt-12 grid grid-cols-1 gap-5 md:grid-cols-2">
        {pillars.map((p) => {
          const Icon = p.icon;
          return (
            <div
              key={p.title}
              className="rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6"
            >
              <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                <Icon className="h-5 w-5" />
              </div>
              <h2 className="mt-4 text-[18px] font-semibold text-[var(--k-text)]">{p.title}</h2>
              <p className="mt-2 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                {p.body}
              </p>
            </div>
          );
        })}
      </div>

      <div className="mt-12 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-6">
        <div className="text-[15px] font-semibold text-[var(--k-text)]">
          Responsible disclosure & security inquiries
        </div>
        <p className="mt-1.5 text-[14px] text-[var(--k-text-secondary)]">
          Report vulnerabilities or request enterprise security questionnaires via{" "}
          <span className="font-mono text-[var(--k-accent)]">{SUPPORT_EMAIL}</span>.
        </p>
      </div>
    </div>
  );
}

/* ---------- /changelog ---------- */

export function ChangelogPage() {
  usePageMeta("Changelog", "Product releases and control-room improvements across Kumiro.");

  const entries = [
    {
      version: "v2.4",
      date: "December 2026",
      tag: "NEW",
      title: "Unified Dodo Payments billing, 14-day trials, and interactive DAG graph",
      bullets: [
        "Launched Pro ($8/mo or $80/yr) and Team ($20/seat/mo or $200/seat/yr) subscriptions with 14-day trials.",
        "Added interactive dependency DAG view alongside Kanban boards inside every room.",
        "Upgraded split-pane diff inspection with inline lease-coverage verification badges.",
      ],
    },
    {
      version: "v2.3",
      date: "November 2026",
      tag: "IMPROVED",
      title: "Instant circuit breakers & live TTL lease countdowns",
      bullets: [
        "Automatically trips agents that attempt repeated writes outside their active file leases.",
        "Added one-click Reset Breaker and room-wide Pause controls directly in the Console.",
        "Expanded MCP join snippet templates for Claude Code, Codex, Gemini CLI, Cursor, Copilot, and Windsurf.",
      ],
    },
    {
      version: "v2.2",
      date: "October 2026",
      tag: "SHIPPED",
      title: "SHA-pinned Approve & Merge gate for Connect GitHub",
      bullets: [
        "Pinned squash merges to the exact reviewed head_sha to eliminate race conditions.",
        "Enforced strict separation between artifact creator and human approver.",
      ],
    },
  ];

  return (
    <div className="mx-auto max-w-[860px] px-4 py-16 sm:px-6 lg:py-24">
      <Badge tone="violet">CHANGELOG</Badge>
      <h1 className="mt-4 text-[36px] font-semibold tracking-[-0.03em] text-[var(--k-text)]">
        What’s new in Kumiro
      </h1>
      <div className="mt-12 space-y-8 border-l border-[var(--k-border-strong)] pl-6">
        {entries.map((entry) => (
          <article key={entry.version} className="relative">
            <span className="absolute -left-[31px] top-1.5 h-2.5 w-2.5 rounded-full bg-[var(--k-accent)] ring-4 ring-[var(--k-bg)]" />
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="font-mono text-[13px] font-semibold text-[var(--k-accent)]">
                {entry.version}
              </span>
              <Badge tone="neutral">{entry.tag}</Badge>
              <span className="font-mono text-[12px] text-[var(--k-text-muted)]">{entry.date}</span>
            </div>
            <h2 className="mt-2 text-[20px] font-semibold text-[var(--k-text)]">{entry.title}</h2>
            <ul className="mt-3 space-y-2 text-[14px] text-[var(--k-text-secondary)]">
              {entry.bullets.map((b) => (
                <li key={b} className="flex items-start gap-2">
                  <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]" />
                  <span>{b}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </div>
  );
}

/* ---------- /legal/* ---------- */

export function LegalPage({ kind }: { kind: "privacy" | "terms" | "refund" | "commerce" }) {
  const titles: Record<typeof kind, string> = {
    privacy: "Privacy Policy",
    terms: "Terms of Service",
    refund: "Refund Policy",
    commerce: "特定商取引法に基づく表記 / Commercial Disclosure",
  };

  usePageMeta(titles[kind], `Kumiro ${titles[kind]}.`);
  const source = LEGAL_SOURCES[kind].replaceAll("{{support_email}}", SUPPORT_EMAIL);

  return (
    <div
      className="mx-auto max-w-[860px] px-4 py-16 sm:px-6 lg:py-24"
      lang={kind === "commerce" ? "ja" : "en"}
    >
      <Badge tone="neutral">LEGAL</Badge>
      <h1 className="mt-4 text-[30px] font-semibold tracking-[-0.03em] text-[var(--k-text)] sm:text-[38px]">
        {titles[kind]}
      </h1>
      <p className="mt-2 font-mono text-[12px] text-[var(--k-text-muted)]">
        Contact: {SUPPORT_EMAIL}
      </p>
      <div className="mt-10">
        <LegalMarkdown source={source} />
      </div>
    </div>
  );
}
