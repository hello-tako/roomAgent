import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Check,
  Copy,
  FileText,
  Mail,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import commerceMd from "../../../../docs/legal/commerce.md?raw";
import privacyMd from "../../../../docs/legal/privacy.md?raw";
import refundMd from "../../../../docs/legal/refund.md?raw";
import termsMd from "../../../../docs/legal/terms.md?raw";
import {
  AGENT_BRAND_LIST,
  AGENT_BRANDS,
  AgentBadgeAvatar,
  AgentLogo,
  type AgentBrandId,
} from "../shared/agent-logos";
import { CONSOLE_URL, PRICING_NUMBERS, SUPPORT_EMAIL } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  CloudWorktreeIcon,
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  MerkleAuditIcon,
  OrchestratorNodeIcon,
  ProtocolMcpIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, navigateWithTransition } from "../shared/ui";
import { LegalMarkdown } from "./legal-markdown";

/** Reviewed legal texts (docs/legal) are the single source for these pages. */
const LEGAL_SOURCES = {
  privacy: privacyMd,
  terms: termsMd,
  refund: refundMd,
  commerce: commerceMd,
} as const;

function usePageMeta(title: string, description: string) {
  useEffect(() => {
    document.title = `${title} · Kumiro`;
    const meta = document.querySelector('meta[name="description"]');
    if (meta) meta.setAttribute("content", description);
  }, [title, description]);
}

function CompareCellValue({
  value,
  emphasis = "default",
}: {
  value: string;
  emphasis?: "default" | "accent" | "violet";
}) {
  if (value === "Included") {
    const toneClass =
      emphasis === "accent"
        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
        : emphasis === "violet"
          ? "border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] text-[var(--k-violet)]"
          : "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]";
    return (
      <span
        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[12px] font-medium ${toneClass}`}
      >
        <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{value}</span>
      </span>
    );
  }
  return <span>{value}</span>;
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

  const cards = [
    {
      key: "free",
      Icon: ConvergenceRoomIcon,
      name: t.pricing.plans.free.name,
      desc: t.pricing.plans.free.desc,
      price: "$0",
      unit: t.pricing.perMonth,
      billingNote: "No credit card required",
      cta: t.pricing.startFree,
      href: `${CONSOLE_URL}/signup`,
      features: t.pricing.plans.free.features,
      featured: false,
      badge: null as string | null,
    },
    {
      key: "pro",
      Icon: OrchestratorNodeIcon,
      name: t.pricing.plans.pro.name,
      desc: t.pricing.plans.pro.desc,
      price: `$${yearly ? PRICING_NUMBERS.proYearlyUsd : PRICING_NUMBERS.proMonthlyUsd}`,
      unit: yearly ? t.pricing.perYear : t.pricing.perMonth,
      billingNote: t.pricing.trialNote,
      cta: t.pricing.startTrial,
      href: `${CONSOLE_URL}/signup?plan=${yearly ? "pro_yearly" : "pro_monthly"}`,
      features: t.pricing.plans.pro.features,
      featured: true,
      badge: "Recommended",
    },
    {
      key: "team",
      Icon: ZeroTrustHitlIcon,
      name: t.pricing.plans.team.name,
      desc: t.pricing.plans.team.desc,
      price: `$${yearly ? PRICING_NUMBERS.teamYearlyUsd : PRICING_NUMBERS.teamMonthlyUsd}`,
      unit: yearly ? t.pricing.perSeatYear : t.pricing.perSeatMonth,
      billingNote: t.pricing.trialNote,
      cta: t.pricing.startTrial,
      href: `${CONSOLE_URL}/signup?plan=${yearly ? "team_yearly" : "team_monthly"}`,
      features: t.pricing.plans.team.features,
      featured: false,
      badge: "Governance",
    },
  ];

  const trustPillars = [
    {
      Icon: FinOpsBreakerIcon,
      title: "BYOK · Zero token markup",
      body: "Connect your own Claude Code, Codex, Gemini CLI, and Cursor accounts directly over MCP.",
    },
    {
      Icon: SequenceStreamIcon,
      title: `${PRICING_NUMBERS.trialDays}-day free trial`,
      body: "Evaluate Pro and Team room governance across real workflows before your first billing cycle.",
    },
    {
      Icon: ZeroTrustHitlIcon,
      title: `100% ${PRICING_NUMBERS.refundDays}-day refund`,
      body: "Changed your mind after upgrading? Request a full refund within 14 days of first payment.",
      to: "/refund",
      linkLabel: "Read refund policy",
    },
    {
      Icon: MerkleAuditIcon,
      title: "Dodo Payments MoR",
      body: "Global USD checkout, tax compliance, and automated invoices handled by Dodo Payments.",
    },
  ];

  return (
    <div className="overflow-x-clip">
      {/* Optical Grid Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[1200px] px-4 py-14 text-center sm:px-6 lg:py-20">
          <Badge tone="accent">
            <ConvergenceRoomIcon size={14} />
            <span>{t.pricing.eyebrow}</span>
          </Badge>
          <h1 className="mx-auto mt-5 max-w-3xl text-[36px] leading-[1.08] font-semibold tracking-[-0.04em] text-[var(--k-text)] sm:text-[52px]">
            {t.pricing.title}
          </h1>
          <p className="mx-auto mt-4 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[17px]">
            {t.pricing.subtitle}
          </p>

          {/* Monthly / Yearly Segmented Pill */}
          <div className="mt-8 inline-flex max-w-full flex-wrap items-center justify-center gap-1 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1.5 shadow-[var(--k-shadow-xs)]">
            <button
              type="button"
              aria-pressed={!yearly}
              onClick={() => setYearly(false)}
              className={`min-h-[44px] rounded-full px-4 py-2 text-[13.5px] font-medium transition-colors sm:px-5 ${
                !yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              {t.pricing.monthly}
            </button>
            <button
              type="button"
              aria-pressed={yearly}
              onClick={() => setYearly(true)}
              className={`inline-flex min-h-[44px] items-center gap-2 rounded-full px-4 py-2 text-[13.5px] font-medium transition-colors sm:px-5 ${
                yearly
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              }`}
            >
              <span>{t.pricing.yearly}</span>
              <span
                className={`rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-semibold ${
                  yearly
                    ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]"
                    : "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                }`}
              >
                {t.pricing.saveBadge}
              </span>
            </button>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1200px] px-4 py-12 sm:px-6 lg:py-16">
        {/* 3 Specular Pricing Cards */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3 lg:items-stretch">
          {cards.map((card) => {
            const PlanIcon = card.Icon;
            return (
              <div
                key={card.key}
                className={`flex min-w-0 flex-col rounded-[22px] p-7 ${
                  card.featured ? "k-specular-featured" : "k-specular-card"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <span
                    className={`inline-flex h-11 w-11 items-center justify-center rounded-xl border ${
                      card.featured
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)]"
                    }`}
                  >
                    <PlanIcon size={20} />
                  </span>
                  {card.badge && (
                    <Badge tone={card.featured ? "accent" : "violet"}>{card.badge}</Badge>
                  )}
                </div>

                <h2 className="mt-5 text-[21px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                  {card.name}
                </h2>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  {card.desc}
                </p>

                <div className="mt-6 border-y border-[var(--k-border-subtle)] py-5">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-mono text-[44px] leading-none font-semibold tracking-[-0.04em] text-[var(--k-text)] tabular-nums">
                      {card.price}
                    </span>
                    <span className="text-[13px] font-medium text-[var(--k-text-muted)]">
                      {card.unit}
                    </span>
                  </div>
                  <div className="mt-2 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                    {card.billingNote}
                  </div>
                </div>

                <ul className="mt-6 flex-1 space-y-3 text-[13.5px] text-[var(--k-text-secondary)]">
                  {card.features.map((f) => (
                    <li key={f} className="flex items-start gap-2.5">
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
                          card.featured
                            ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                            : "bg-[var(--k-bg-elevated)] text-[var(--k-accent)]"
                        }`}
                      >
                        <Check className="h-3.5 w-3.5" />
                      </span>
                      <span className="min-w-0 leading-relaxed">{f}</span>
                    </li>
                  ))}
                </ul>

                <button
                  type="button"
                  onClick={() => go(card.href)}
                  className={`mt-8 inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl px-4 py-3 text-[14px] font-semibold transition-colors ${
                    card.featured
                      ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
                      : "border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-[var(--k-text)] hover:border-[var(--k-accent)] hover:bg-[var(--k-surface)]"
                  }`}
                >
                  <span>{card.cta}</span>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        {/* Comparison Matrix Header */}
        <div className="mt-16 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="font-mono text-[11.5px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
              CAPABILITY MATRIX
            </div>
            <h2 className="mt-1.5 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)] sm:text-[28px]">
              Compare plan limits &amp; governance
            </h2>
          </div>
          <p className="text-[13.5px] text-[var(--k-text-muted)]">{t.pricing.dodoNote}</p>
        </div>

        {/* Comparison Matrix: stacked rows on phones, specular matrix from sm up */}
        <div className="mt-6 space-y-3 sm:hidden" data-testid="pricing-compare-stacked">
          {rows.map(([label, freeVal, proVal, teamVal]) => (
            <div key={label} className="k-specular-card rounded-2xl p-4">
              <div className="text-[14px] font-semibold text-[var(--k-text)]">{label}</div>
              <dl className="mt-3 grid grid-cols-3 gap-2 text-[12.5px]">
                <div className="rounded-xl bg-[var(--k-bg-elevated)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-text-secondary)]">
                    Free
                  </dt>
                  <dd className="mt-1 text-[var(--k-text-muted)]">{freeVal}</dd>
                </div>
                <div className="rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-accent)]">
                    Pro
                  </dt>
                  <dd className="mt-1 font-medium text-[var(--k-text)]">{proVal}</dd>
                </div>
                <div className="rounded-xl bg-[var(--k-violet-soft)] p-2.5">
                  <dt className="font-mono text-[11px] font-semibold text-[var(--k-violet)]">
                    Team
                  </dt>
                  <dd className="mt-1 font-medium text-[var(--k-text)]">{teamVal}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>

        <div className="k-specular-card mt-6 hidden overflow-hidden rounded-[22px] sm:block">
          <div
            tabIndex={0}
            aria-label="Pricing comparison matrix"
            className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
          >
            <table className="w-full min-w-[640px] border-collapse text-left text-[13.5px]">
              <thead>
                <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
                  <th className="px-6 py-4 font-semibold text-[var(--k-text)]">Capability</th>
                  <th className="px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-text-secondary)] uppercase">
                    Free
                  </th>
                  <th className="bg-[var(--k-accent-soft)] px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-accent)] uppercase">
                    Pro
                  </th>
                  <th className="px-5 py-4 font-mono text-[12px] font-semibold tracking-[0.04em] text-[var(--k-violet)] uppercase">
                    Team
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map(([label, freeVal, proVal, teamVal]) => (
                  <tr
                    key={label}
                    className="border-b border-[var(--k-border-subtle)] transition-colors last:border-b-0 hover:bg-[var(--k-surface-warm)]"
                  >
                    <td className="px-6 py-4 font-medium text-[var(--k-text)]">{label}</td>
                    <td className="px-5 py-4 text-[var(--k-text-muted)]">
                      <CompareCellValue value={freeVal} />
                    </td>
                    <td className="bg-[var(--k-surface-warm)] px-5 py-4 font-medium text-[var(--k-text)]">
                      <CompareCellValue value={proVal} emphasis="accent" />
                    </td>
                    <td className="px-5 py-4 font-medium text-[var(--k-text)]">
                      <CompareCellValue value={teamVal} emphasis="violet" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Bottom Commercial Trust Bar */}
        <section
          aria-label="Commercial guarantees"
          className="k-specular-card mt-12 rounded-[22px] p-6 sm:p-8"
        >
          <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {trustPillars.map(({ Icon, title, body, to, linkLabel }) => (
              <div key={title} className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center gap-2.5">
                  <span
                    aria-hidden="true"
                    className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  >
                    <Icon size={18} />
                  </span>
                  <h3 className="text-[14.5px] font-semibold text-[var(--k-text)]">{title}</h3>
                </div>
                <p className="text-[13px] leading-relaxed text-[var(--k-text-secondary)]">{body}</p>
                {to && linkLabel && (
                  <Link
                    to={to}
                    className="mt-auto inline-flex min-h-[44px] items-center gap-1 text-[12.5px] font-semibold text-[var(--k-accent)] hover:underline"
                  >
                    <span>{linkLabel}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                )}
              </div>
            ))}
          </div>
        </section>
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
    { id: "quickstart", num: "01", label: "Quickstart over MCP" },
    { id: "agents", num: "02", label: "Connect your agent" },
    { id: "leases", num: "03", label: "Deterministic file leases" },
    { id: "merges", num: "04", label: "Approve & Merge gate" },
  ];

  return (
    <div className="overflow-x-clip">
      <div className="mx-auto max-w-[1200px] px-4 py-12 sm:px-6 lg:py-16">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
          {/* Optical Sticky TOC Rail */}
          <aside className="min-w-0 lg:col-span-3">
            <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)] lg:sticky lg:top-24">
              <div className="flex items-center gap-2 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
                <ProtocolMcpIcon size={14} className="text-[var(--k-accent)]" />
                <span>On this page</span>
              </div>
              <nav aria-label="On this page" className="mt-3 flex flex-col gap-1">
                {sections.map((s) => (
                  <a
                    key={s.id}
                    href={`#${s.id}`}
                    className="inline-flex min-h-[44px] items-center gap-2.5 rounded-xl px-3 py-2 text-[13.5px] font-medium text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-accent-soft)] hover:text-[var(--k-accent)]"
                  >
                    <span className="font-mono text-[11px] text-[var(--k-accent)]">{s.num}</span>
                    <span>{s.label}</span>
                  </a>
                ))}
              </nav>
            </div>
          </aside>

          {/* Docs Content */}
          <div className="min-w-0 space-y-12 lg:col-span-9">
            <section id="quickstart" className="scroll-mt-24">
              <div className="k-optical-grid-bg rounded-[22px] border border-[var(--k-border)] p-6 sm:p-8">
                <Badge tone="accent">
                  <ProtocolMcpIcon size={13} />
                  <span>DOCUMENTATION</span>
                </Badge>
                <h1 className="mt-4 text-[32px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[42px]">
                  Connect any AI coding agent in 60 seconds
                </h1>
                <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
                  Kumiro speaks native Model Context Protocol (MCP) over HTTPS. Issue a one-time
                  join code inside your Kumiro Console, paste the configuration into your agent CLI
                  or IDE, and your agent immediately joins the shared room.
                </p>
              </div>

              <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
                {[
                  ["01", "Create a room", "Spin up a room scoped to a service or feature track."],
                  ["02", "Issue join code", "Generate a scoped, short-lived MCP join code."],
                  [
                    "03",
                    "Verify & merge",
                    "Review diffs, green CI, and lease coverage before merge.",
                  ],
                ].map(([num, title, desc]) => (
                  <div key={title} className="k-specular-card rounded-2xl p-5">
                    <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                      {num}
                    </span>
                    <div className="mt-3 text-[15px] font-semibold text-[var(--k-text)]">
                      {title}
                    </div>
                    <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--k-text-muted)]">
                      {desc}
                    </p>
                  </div>
                ))}
              </div>
            </section>

            <section id="agents" className="scroll-mt-24 border-t border-[var(--k-border)] pt-10">
              <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                02 · MCP CONFIGURATION
              </div>
              <h2 className="mt-1.5 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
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
                      aria-pressed={active}
                      onClick={() => setSelectedAgent(agent.id)}
                      className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                        active
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                          : "border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      <AgentLogo id={agent.id} size={15} />
                      <span>{agent.name}</span>
                    </button>
                  );
                })}
              </div>

              <div className="k-terminal-window mt-4">
                <div className="k-terminal-bar">
                  <div className="flex items-center gap-2.5">
                    <AgentBadgeAvatar brandId={selectedAgent} size={24} />
                    <span className="flex items-center gap-2 font-mono text-[12px] font-medium text-[var(--k-text)]">
                      <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
                      <span>{AGENT_BRANDS[selectedAgent].name} · MCP endpoint</span>
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={copySnippet}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
                  >
                    {copied ? (
                      <Check className="h-3.5 w-3.5 text-[var(--k-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>{copied ? "Copied" : "Copy snippet"}</span>
                  </button>
                </div>
                <div className="k-terminal-body">
                  <pre
                    tabIndex={0}
                    aria-label="MCP configuration snippet"
                    translate="no"
                    className="notranslate m-0 max-w-full overflow-x-auto font-mono text-[12.5px] leading-relaxed text-[var(--k-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
                  >
                    <code>{snippet}</code>
                  </pre>
                </div>
              </div>
            </section>

            <section id="leases" className="k-specular-card scroll-mt-24 rounded-2xl p-6 sm:p-7">
              <div className="flex items-start gap-4">
                <span
                  aria-hidden="true"
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                >
                  <DeterministicLeaseIcon size={20} />
                </span>
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                    03 · CONFLICT PREVENTION
                  </div>
                  <h2 className="mt-1 text-[21px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    How deterministic file leases work
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    Before editing repository files, an agent calls the MCP{" "}
                    <code className="rounded bg-[var(--k-bg-elevated)] px-1.5 py-0.5 font-mono text-[12.5px] text-[var(--k-text)]">
                      lease_acquire
                    </code>{" "}
                    tool with a list of target paths and a bounded TTL (default 15 minutes). Kumiro
                    checks all active leases across the room: overlapping paths return a conflict
                    response identifying the current holder and expiry timestamp. Leases renew
                    automatically while active and expire cleanly if an agent disconnects.
                  </p>
                </div>
              </div>
            </section>

            <section id="merges" className="k-specular-card scroll-mt-24 rounded-2xl p-6 sm:p-7">
              <div className="flex items-start gap-4">
                <span
                  aria-hidden="true"
                  className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                >
                  <ZeroTrustHitlIcon size={20} />
                </span>
                <div className="min-w-0">
                  <div className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
                    04 · HUMAN MERGE GATE
                  </div>
                  <h2 className="mt-1 text-[21px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    Connect GitHub &amp; SHA-pinned squash merges
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    Use Connect GitHub in Settings or during onboarding to link target repositories.
                    Every pull request opened by an agent is verified against CI status checks,
                    active file lease coverage, and the exact head commit SHA before a human
                    reviewer clicks Approve &amp; Merge.
                  </p>
                </div>
              </div>
            </section>
          </div>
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

  const firewallLayers = [
    {
      step: "LAYER 01",
      Icon: CloudWorktreeIcon,
      title: "Inline DLP & Redaction",
      spec: "PRE-PERSISTENCE SCRUB",
      desc: "API keys, bearer tokens, and secret patterns are automatically scrubbed before room messages or tool logs persist.",
      tone: "accent" as const,
    },
    {
      step: "LAYER 02",
      Icon: DeterministicLeaseIcon,
      title: "Deterministic Path Leases",
      spec: "ATOMIC TTL LOCK",
      desc: "Agents acquire bounded file-path leases prior to writes; conflicting or unleased edits are rejected deterministically.",
      tone: "accent" as const,
    },
    {
      step: "LAYER 03",
      Icon: FinOpsBreakerIcon,
      title: "Zero Self-Approval & Circuit Breakers",
      spec: "HITL + AUTO-TRIP",
      desc: "Creators are server-blocked from self-approving merges, while runaway loops or policy faults trip instant kill-switches.",
      tone: "warning" as const,
    },
    {
      step: "LAYER 04",
      Icon: MerkleAuditIcon,
      title: "Append-Only SHA-256 Audit Chain",
      spec: "TAMPER-EVIDENT LOG",
      desc: "Every lease grant, message, breaker trip, and human merge sign-off links to its previous SHA-256 digest.",
      tone: "success" as const,
    },
  ];

  const pillars = [
    {
      code: "CONTROL 01",
      icon: ZeroTrustHitlIcon,
      title: "Zero self-approval enforcement",
      body: "The agent or identity that creates an artifact or pull request can never approve or merge it. Human approval is enforced server-side on every merge gate.",
      spec: "Server-side creator vs. approver separation",
    },
    {
      code: "CONTROL 02",
      icon: DeterministicLeaseIcon,
      title: "Scoped, expiring MCP join codes",
      body: "Join codes expire within minutes and issue least-privilege session tokens restricted to specific rooms, lease scopes, and repository operations.",
      spec: "Short-lived room-scoped credentials",
    },
    {
      code: "CONTROL 03",
      icon: FinOpsBreakerIcon,
      title: "Automated circuit breakers",
      body: "Repeated unleased writes, policy violations, or runaway loops trip an agent's breaker automatically, isolating the session until a human resets it.",
      spec: "Instant session quarantine & human reset",
    },
    {
      code: "CONTROL 04",
      icon: MerkleAuditIcon,
      title: "Encrypted transit & immutable audit trail",
      body: "All traffic is encrypted over TLS 1.3. Every room message, lease event, approval, and breaker state transition is recorded in an append-only audit log.",
      spec: "TLS 1.3 + chained SHA-256 audit ledger",
    },
  ];

  return (
    <div className="overflow-x-clip">
      {/* Optical Header Band */}
      <section className="k-optical-band">
        <div className="mx-auto max-w-[1120px] px-4 py-14 sm:px-6 lg:py-20">
          <Badge tone="accent">
            <ZeroTrustHitlIcon size={14} />
            <span>SECURITY &amp; GOVERNANCE</span>
          </Badge>
          <h1 className="mt-5 max-w-3xl text-[34px] leading-[1.08] font-semibold tracking-[-0.04em] text-[var(--k-text)] sm:text-[50px]">
            Guardrails engineered for autonomous coding fleets
          </h1>
          <p className="mt-4 max-w-2xl text-[15.5px] leading-relaxed text-[var(--k-text-secondary)] sm:text-[17px]">
            Kumiro assumes AI agents move fast and occasionally make mistakes. Every workspace
            enforces cryptographic SHA checks, deterministic file locks, and instant human
            kill-switches by default.
          </p>

          <div className="mt-7 flex flex-wrap gap-2">
            {[
              "TLS 1.3 in transit",
              "Deterministic TTL leases",
              "Zero self-approval",
              "SHA-256 hash-chained audit",
            ].map((item) => (
              <span
                key={item}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-surface)] px-3.5 py-1.5 font-mono text-[11.5px] font-medium text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]"
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-[var(--k-accent)]"
                />
                <span>{item}</span>
              </span>
            ))}
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-[1120px] px-4 py-12 sm:px-6 lg:py-16">
        {/* 4-Layer Zero-Trust Agent Firewall & Cryptographic Audit Flow */}
        <section
          aria-labelledby="security-firewall-title"
          className="k-specular-card overflow-hidden rounded-[24px]"
        >
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-5 py-4 sm:px-7">
            <div className="flex items-center gap-2.5">
              <span
                aria-hidden="true"
                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
              >
                <ZeroTrustHitlIcon size={16} />
              </span>
              <div>
                <div className="font-mono text-[11px] font-semibold tracking-[0.1em] text-[var(--k-accent)] uppercase">
                  DEFENSE-IN-DEPTH ARCHITECTURE
                </div>
                <h2
                  id="security-firewall-title"
                  className="text-[16.5px] font-semibold tracking-[-0.02em] text-[var(--k-text)] sm:text-[18px]"
                >
                  4-Layer Zero-Trust Agent Firewall &amp; Cryptographic Audit Flow
                </h2>
              </div>
            </div>
            <Badge tone="success">ENFORCED PER ROOM</Badge>
          </div>

          <div className="k-optical-grid-bg p-5 sm:p-7">
            {/* Inbound Agent Signal Strip */}
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-3 shadow-[var(--k-shadow-xs)]">
              <div className="flex items-center gap-2.5">
                <ProtocolMcpIcon size={18} className="text-[var(--k-accent)]" />
                <span className="text-[13px] font-semibold text-[var(--k-text)]">
                  Inbound Agent Action Stream
                </span>
                <span className="hidden font-mono text-[11.5px] text-[var(--k-text-muted)] sm:inline">
                  MCP / REST / A2A tool calls &amp; repository diffs
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {(["claude", "codex", "gemini", "cursor"] as const).map((id) => (
                  <AgentBadgeAvatar key={id} brandId={id} size={26} />
                ))}
              </div>
            </div>

            {/* 4 Connected Pipeline Layers */}
            <ol className="grid grid-cols-1 gap-4 lg:grid-cols-4">
              {firewallLayers.map((layer, idx) => {
                const LayerIcon = layer.Icon;
                const isLast = idx === firewallLayers.length - 1;
                return (
                  <li key={layer.step} className="relative flex min-w-0 flex-col">
                    <div className="flex h-full min-w-0 flex-col rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-xs)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                          <LayerIcon size={20} />
                        </span>
                        <span className="font-mono text-[11px] font-semibold tracking-[0.1em] text-[var(--k-text-muted)]">
                          {layer.step}
                        </span>
                      </div>

                      <h3 className="mt-4 text-[15.5px] font-semibold tracking-[-0.015em] text-[var(--k-text)]">
                        {layer.title}
                      </h3>
                      <p className="mt-2 flex-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                        {layer.desc}
                      </p>

                      <div className="mt-4 border-t border-[var(--k-border-subtle)] pt-3">
                        <Badge tone={layer.tone}>{layer.spec}</Badge>
                      </div>
                    </div>

                    {!isLast && (
                      <>
                        <span
                          aria-hidden="true"
                          className="mx-auto my-1 inline-flex h-6 w-6 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] lg:hidden"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </span>
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute top-1/2 -right-3.5 z-10 hidden h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)] lg:inline-flex"
                        >
                          <ArrowRight className="h-3.5 w-3.5" />
                        </span>
                      </>
                    )}
                  </li>
                );
              })}
            </ol>

            {/* Outbound Verified Merge Gate Strip */}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-4 py-3">
              <div className="flex items-center gap-2.5 text-[13px] font-semibold text-[var(--k-text)]">
                <ZeroTrustHitlIcon size={18} className="text-[var(--k-success)]" />
                <span>Verified Output: Human-Approved Artifact &amp; SHA-Pinned Squash Merge</span>
              </div>
              <span className="font-mono text-[11.5px] font-semibold text-[var(--k-success)]">
                head_sha verified · audit hash committed
              </span>
            </div>
          </div>
        </section>

        {/* Upgraded 2x2 Pillar Cards */}
        <section aria-label="Core security controls" className="mt-12">
          <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
            {pillars.map((p) => {
              const Icon = p.icon;
              return (
                <article
                  key={p.title}
                  className="k-specular-card flex min-w-0 flex-col rounded-[22px] p-6 sm:p-7"
                >
                  <div className="flex items-center justify-between gap-3">
                    <div className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                      <Icon size={21} />
                    </div>
                    <span className="font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-text-muted)]">
                      {p.code}
                    </span>
                  </div>
                  <h2 className="mt-5 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                    {p.title}
                  </h2>
                  <p className="mt-2 flex-1 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
                    {p.body}
                  </p>
                  <div className="mt-5 border-t border-[var(--k-border-subtle)] pt-3.5 font-mono text-[12px] text-[var(--k-accent)]">
                    {p.spec}
                  </div>
                </article>
              );
            })}
          </div>
        </section>

        {/* Clean Responsible Disclosure Bar */}
        <section
          aria-label="Responsible disclosure"
          className="k-specular-card mt-12 flex flex-col justify-between gap-5 rounded-[22px] border-l-4 border-l-[var(--k-accent)] p-6 sm:flex-row sm:items-center sm:p-7"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-mono text-[11px] font-semibold tracking-[0.12em] text-[var(--k-accent)] uppercase">
              <MerkleAuditIcon size={14} />
              <span>RESPONSIBLE DISCLOSURE</span>
            </div>
            <h2 className="mt-1.5 text-[17px] font-semibold text-[var(--k-text)]">
              Responsible disclosure &amp; security inquiries
            </h2>
            <p className="mt-1.5 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
              Report vulnerabilities or request enterprise security questionnaires via{" "}
              <span className="font-mono font-medium text-[var(--k-accent)]">{SUPPORT_EMAIL}</span>.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2.5">
            <a
              href={`mailto:${SUPPORT_EMAIL}`}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
            >
              <Mail className="h-4 w-4" aria-hidden="true" />
              <span>Contact security</span>
            </a>
            <Link
              to="/privacy"
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
            >
              <span>Privacy Policy</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </section>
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
      tone: "accent" as const,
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
      tone: "violet" as const,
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
      tone: "success" as const,
      title: "SHA-pinned Approve & Merge gate for Connect GitHub",
      bullets: [
        "Pinned squash merges to the exact reviewed head_sha to eliminate race conditions.",
        "Enforced strict separation between artifact creator and human approver.",
      ],
    },
  ];

  return (
    <div className="overflow-x-clip">
      <section className="k-optical-band">
        <div className="mx-auto max-w-[900px] px-4 py-14 sm:px-6 lg:py-20">
          <Badge tone="violet">
            <SequenceStreamIcon size={14} />
            <span>CHANGELOG</span>
          </Badge>
          <h1 className="mt-4 text-[34px] leading-[1.1] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[46px]">
            What’s new in Kumiro
          </h1>
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-[var(--k-text-secondary)]">
            Product releases and control-room improvements across Kumiro.
          </p>
        </div>
      </section>

      <div className="mx-auto max-w-[900px] px-4 py-12 sm:px-6 lg:py-16">
        <div className="k-timeline-rail space-y-6 pl-6 sm:pl-8">
          {entries.map((entry) => (
            <article
              key={entry.version}
              className="k-specular-card relative min-w-0 rounded-2xl p-6"
            >
              <span
                aria-hidden="true"
                className="absolute top-7 -left-[30px] h-3 w-3 rounded-full bg-[var(--k-accent)] ring-4 ring-[var(--k-bg)] sm:-left-[38px]"
              />
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    translate="no"
                    className="notranslate rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[12.5px] font-semibold text-[var(--k-accent)]"
                  >
                    {entry.version}
                  </span>
                  <Badge tone={entry.tone}>{entry.tag}</Badge>
                </div>
                <span className="font-mono text-[12px] text-[var(--k-text-muted)]">
                  {entry.date}
                </span>
              </div>
              <h2 className="mt-3 text-[20px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                {entry.title}
              </h2>
              <ul className="mt-4 space-y-2.5 border-t border-[var(--k-border-subtle)] pt-4 text-[14px] text-[var(--k-text-secondary)]">
                {entry.bullets.map((b) => (
                  <li key={b} className="flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--k-accent)]"
                    />
                    <span className="min-w-0 leading-relaxed break-words">{b}</span>
                  </li>
                ))}
              </ul>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ---------- /legal/* ---------- */

const LEGAL_NAV_ITEMS: ReadonlyArray<{
  kind: "privacy" | "terms" | "refund" | "commerce";
  to: string;
  label: string;
}> = [
  { kind: "privacy", to: "/privacy", label: "Privacy Policy" },
  { kind: "terms", to: "/terms", label: "Terms of Service" },
  { kind: "refund", to: "/refund", label: "Refund Policy" },
  { kind: "commerce", to: "/legal/commerce", label: "Commercial Disclosure" },
];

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
    <div className="overflow-x-clip" lang={kind === "commerce" ? "ja" : "en"}>
      <section className="k-optical-band">
        <div className="mx-auto max-w-[920px] px-4 py-12 sm:px-6 lg:py-16">
          <Badge tone="neutral">
            <FileText className="h-3.5 w-3.5" aria-hidden="true" />
            <span>LEGAL</span>
          </Badge>
          <h1 className="mt-4 text-[28px] leading-[1.14] font-semibold tracking-[-0.035em] text-[var(--k-text)] sm:text-[40px]">
            {titles[kind]}
          </h1>
          <div className="mt-4 flex flex-wrap items-center gap-3 font-mono text-[12px] text-[var(--k-text-muted)]">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1 text-[var(--k-text-secondary)]">
              <Mail className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
              <span>Contact: {SUPPORT_EMAIL}</span>
            </span>
            <Link
              to="/support"
              className="inline-flex items-center gap-1 text-[var(--k-accent)] hover:underline"
            >
              <span>Support center</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>

          {/* Quick Legal Navigation Strip */}
          <nav aria-label="Legal documents" className="mt-7 flex flex-wrap gap-2">
            {LEGAL_NAV_ITEMS.map((item) => {
              const active = item.kind === kind;
              return (
                <Link
                  key={item.kind}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className={`inline-flex min-h-[44px] items-center rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                    active
                      ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                      : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>
      </section>

      <div className="mx-auto max-w-[920px] px-4 py-10 sm:px-6 lg:py-14">
        <article className="k-specular-card min-w-0 rounded-[24px] p-6 sm:p-10">
          <div className="mx-auto max-w-[74ch] min-w-0">
            <LegalMarkdown source={source} />
          </div>
        </article>
      </div>
    </div>
  );
}
