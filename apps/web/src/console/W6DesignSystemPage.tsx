import { ArrowRight, Palette, Sparkles } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { readW6Text } from "../api/w6";
import { AGENT_BRAND_LIST, AgentBadgeAvatar } from "../shared/agent-logos";
import { KumiroLogoMark, KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL, isW6PackOnboardingEnabled } from "../shared/constants";
import { useI18n } from "../shared/i18n";
import {
  CloudWorktreeIcon,
  ConvergenceRoomIcon,
  CrdtLiveStageIcon,
  DeterministicLeaseIcon,
  FinOpsBreakerIcon,
  GlassBoxThoughtIcon,
  MerkleAuditIcon,
  OrchestratorNodeIcon,
  SequenceStreamIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { AgentState, type ConsoleMotionState } from "../shared/motion/AgentState";
import { duration, useReducedMotion } from "../shared/motion/tokens";
import { ThemeToggle, useSafeTheme } from "../shared/theme";
import { Badge, EmptyState } from "../shared/ui";

const COLOR_TOKENS = [
  {
    name: "--k-bg",
    labelLight: "Optical Alabaster",
    labelDark: "Optical Obsidian",
    role: "Base viewport canvas",
  },
  {
    name: "--k-bg-rail",
    labelLight: "Precision Cool Slate",
    labelDark: "Recessed Obsidian",
    role: "Left navigation rail & wells",
  },
  {
    name: "--k-surface",
    labelLight: "Specular White",
    labelDark: "Obsidian Surface",
    role: "Cards, panels & Contextual Stage",
  },
  {
    name: "--k-accent",
    labelLight: "Electric Cobalt",
    labelDark: "Luminous Cobalt",
    role: "Interactive CTAs & live indicators",
  },
  {
    name: "--k-cyan",
    labelLight: "Optical Prism Cyan",
    labelDark: "Luminous Prism Cyan",
    role: "Telemetry accents & trace pulses",
  },
  {
    name: "--k-violet",
    labelLight: "Prism Violet",
    labelDark: "Luminous Violet",
    role: "Agent orchestration & MCP highlights",
  },
  {
    name: "--k-success",
    labelLight: "Success",
    labelDark: "Success",
    role: "Verified checks & approvals",
  },
  {
    name: "--k-warning",
    labelLight: "Warning",
    labelDark: "Warning",
    role: "Attention & pending HITL gates",
  },
  {
    name: "--k-danger",
    labelLight: "Danger",
    labelDark: "Danger",
    role: "Blocked actions & circuit breakers",
  },
] as const;

const CORE_VECTOR_ICONS = [
  { name: "ConvergenceRoom", Icon: ConvergenceRoomIcon },
  { name: "OrchestratorNode", Icon: OrchestratorNodeIcon },
  { name: "DeterministicLease", Icon: DeterministicLeaseIcon },
  { name: "CrdtLiveStage", Icon: CrdtLiveStageIcon },
  { name: "GlassBoxThought", Icon: GlassBoxThoughtIcon },
  { name: "ZeroTrustHitl", Icon: ZeroTrustHitlIcon },
  { name: "FinOpsBreaker", Icon: FinOpsBreakerIcon },
  { name: "CloudWorktree", Icon: CloudWorktreeIcon },
  { name: "MerkleAudit", Icon: MerkleAuditIcon },
  { name: "SequenceStream", Icon: SequenceStreamIcon },
] as const;

const BADGE_TONES = [
  "neutral",
  "accent",
  "violet",
  "cyan",
  "success",
  "warning",
  "danger",
] as const;

const DEFAULT_AGENT_STATE = {
  state: "online" as ConsoleMotionState,
  label: "Online",
  description: "Connected and ready for room prompts",
};

const AGENT_STATES: ReadonlyArray<{
  state: ConsoleMotionState;
  label: string;
  description: string;
}> = [
  DEFAULT_AGENT_STATE,
  { state: "idle", label: "Idle", description: "Standing by with an active session" },
  {
    state: "working",
    label: "Working",
    description: "Executing tool calls or editing leased files",
  },
  { state: "done", label: "Done", description: "Completed handoff ready for review" },
  { state: "error", label: "Error", description: "Circuit breaker tripped or check failed" },
  { state: "offline", label: "Offline", description: "Disconnected from control plane" },
];

const RADIUS_SCALE = [
  { token: "--k-radius-md", value: "14px", label: "Medium (Controls & Inputs)" },
  { token: "--k-radius-lg", value: "18px", label: "Large (Cards & Panels)" },
  { token: "--k-radius-xl", value: "20px", label: "Extra Large (Modals & Drawers)" },
] as const;

export function W6DesignSystemPage() {
  const { t } = useI18n();
  const { theme } = useSafeTheme();
  const w6 = readW6Text(t);
  const systemReducedMotion = useReducedMotion();

  const [selectedState, setSelectedState] = useState<ConsoleMotionState>("working");
  const [simulateReduced, setSimulateReduced] = useState(false);

  useEffect(() => {
    document.title = `${w6.designSystem.title} · Kumiro Console`;
  }, [w6.designSystem.title]);

  const effectiveReduced = systemReducedMotion || simulateReduced;
  const packOnboardingEnabled = isW6PackOnboardingEnabled();
  const onboardingHref = packOnboardingEnabled
    ? `${CONSOLE_URL}/onboarding-v2`
    : `${CONSOLE_URL}/onboarding`;
  const activeStateMeta =
    AGENT_STATES.find((item) => item.state === selectedState) ?? DEFAULT_AGENT_STATE;

  return (
    <div
      translate="no"
      className="notranslate min-w-0 max-w-full space-y-6 overflow-x-hidden p-4 sm:p-6"
    >
      {/* Header */}
      <header className="k-mesh-bg flex min-w-0 flex-col justify-between gap-4 rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:flex-row sm:items-center sm:p-6">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-accent-border)]/40 bg-[var(--k-accent-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--k-accent)]">
            <Palette className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate font-mono tracking-wider uppercase">
              Kumiro V9 · Precision Optical
            </span>
          </div>
          <h1 className="mt-2 text-[24px] font-semibold tracking-[-0.025em] text-[var(--k-text)] break-words">
            {w6.designSystem.title}
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--k-text-secondary)] break-words">
            {w6.designSystem.subtitle}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ThemeToggle compact />
          <Badge tone="accent">
            {theme === "dark" ? "Optical Obsidian Dark" : "Optical Alabaster Light"}
          </Badge>
          <Badge tone="success">WCAG 2.1 AA</Badge>
        </div>
      </header>

      {/* V9 Brand Identity & Custom Kumiro Vector Icon Suite */}
      <section
        aria-label="Brand identity and custom vector icons"
        className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[16px] font-semibold tracking-tight text-[var(--k-text)]">
            Convergence Prism Identity &amp; Vector Icon Suite
          </h2>
          <Badge tone="cyan">24px Optical Grid</Badge>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="k-grid-bg flex min-w-0 flex-col justify-between gap-4 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg)] p-4">
            <div className="font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              Convergence Prism Mark &amp; Lockup
            </div>
            <div className="flex flex-wrap items-center gap-5 py-2">
              <div className="flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 shadow-[var(--k-shadow-card)]">
                <KumiroLogoMark size={40} />
              </div>
              <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-3 shadow-[var(--k-shadow-card)]">
                <KumiroWordmark size={26} />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {AGENT_BRAND_LIST.map((agent) => (
                <AgentBadgeAvatar
                  key={agent.id}
                  brandId={agent.id}
                  size={28}
                  status={agent.id === "claude" ? "working" : "online"}
                />
              ))}
            </div>
          </div>

          <div className="min-w-0 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)]/60 p-4 lg:col-span-2">
            <div className="mb-3 font-mono text-[10.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
              Core Orchestration Vector Icons (1.75px Stroke · Duotone Tint)
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {CORE_VECTOR_ICONS.map(({ name, Icon }) => (
                <div
                  key={name}
                  className="flex min-w-0 flex-col items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-1.5 py-3 text-center shadow-[var(--k-shadow-xs)]"
                >
                  <Icon size={22} className="text-[var(--k-accent)]" />
                  <span className="max-w-full truncate font-mono text-[9.5px] tracking-tight text-[var(--k-text-secondary)]">
                    {name}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Canonical Dual-Theme Tokens Surface */}
      <section
        data-theme={theme}
        aria-label={w6.designSystem.tokensSection}
        className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-bg)] p-4 text-[var(--k-text)] sm:p-6"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[16px] font-semibold tracking-tight text-[var(--k-text)]">
            {w6.designSystem.tokensSection}
          </h2>
          <Badge tone="accent">data-theme=&quot;{theme}&quot;</Badge>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {COLOR_TOKENS.map((token) => (
            <div
              key={token.name}
              className="flex min-w-0 items-center gap-3 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-surface)] p-3.5 shadow-[var(--k-shadow-card)]"
            >
              <span
                aria-hidden="true"
                className="h-10 w-10 shrink-0 rounded-xl border border-[var(--k-border-strong)] shadow-[var(--k-shadow-xs)]"
                style={{ backgroundColor: `var(${token.name})` }}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12.5px] font-semibold text-[var(--k-text)]">
                  {token.name}
                </div>
                <div className="truncate text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  {theme === "dark" ? token.labelDark : token.labelLight}
                </div>
                <div className="truncate text-[12px] text-[var(--k-text-muted)]">{token.role}</div>
              </div>
            </div>
          ))}
        </div>

        {/* Typography & Radius/Shadow Scale */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
            <div className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
              Typography Specimens
            </div>
            <div className="space-y-2.5">
              <div
                style={{ fontFamily: "var(--k-font-display)" }}
                className="text-[24px] font-bold tracking-[-0.03em] text-[var(--k-text)]"
              >
                Display Heading · Space Grotesk
              </div>
              <div className="text-[16px] font-semibold text-[var(--k-text)]">
                Section Title · Geist Variable
              </div>
              <p className="text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                Body copy stays crisp across{" "}
                {theme === "dark" ? "Optical Obsidian dark" : "Optical Alabaster light"} surfaces
                with AAA contrast and predictable spacing.
              </p>
              <div className="font-mono text-[11.5px] font-medium text-[var(--k-text-muted)]">
                Code &amp; Telemetry · Geist Mono Variable
              </div>
              <pre
                tabIndex={0}
                aria-label="Design token usage example"
                translate="no"
                className="notranslate overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[12px] text-[var(--k-accent)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
              >
                <code translate="no" className="notranslate">
                  room_join --lease src/console/W6DesignSystemPage.tsx
                </code>
              </pre>
            </div>
          </div>

          <div className="min-w-0 space-y-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-xs)]">
            <div className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
              Radius &amp; Shadow Scale
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              {RADIUS_SCALE.map((item) => (
                <div
                  key={item.token}
                  style={{
                    borderRadius: `var(${item.token})`,
                    boxShadow: "var(--k-shadow-card)",
                  }}
                  className="min-w-0 border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3"
                >
                  <div className="truncate font-mono text-[12px] font-semibold text-[var(--k-text)]">
                    {item.value}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--k-accent)]">
                    {item.token}
                  </div>
                  <div className="mt-1 text-[12px] text-[var(--k-text-muted)]">{item.label}</div>
                </div>
              ))}
            </div>
            <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[12px] text-[var(--k-text-secondary)]">
              Elevation tokens:{" "}
              <code translate="no" className="notranslate">
                --k-shadow-card
              </code>{" "}
              &amp;{" "}
              <code translate="no" className="notranslate">
                --k-shadow-modal
              </code>
            </div>
          </div>
        </div>
      </section>

      {/* Components & Badges + Guided Empty State */}
      <section
        aria-label={w6.designSystem.componentsSection}
        className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-6"
      >
        <h2 className="text-[16px] font-semibold tracking-tight text-[var(--k-text)]">
          {w6.designSystem.componentsSection}
        </h2>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="min-w-0 space-y-3 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4">
            <div className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
              Badge Tones
            </div>
            <div className="flex flex-wrap gap-2">
              {BADGE_TONES.map((tone) => (
                <Badge key={tone} tone={tone}>
                  {tone}
                </Badge>
              ))}
            </div>
            <p className="text-[12.5px] text-[var(--k-text-muted)]">
              Badges communicate room health, lease states, approval gates, and error alerts without
              relying on color alone.
            </p>
          </div>

          <div className="min-w-0">
            <EmptyState
              title="Guided Empty State Card"
              description="Ready to wire a new agent workflow? Start with a curated pack and issue a one-time MCP join command."
              action={
                <Link
                  to={onboardingHref}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)]"
                >
                  <Sparkles className="h-4 w-4" />
                  <span>
                    {packOnboardingEnabled ? "Open Starter Pack Onboarding" : t.onboarding.title}
                  </span>
                  <ArrowRight className="h-4 w-4" />
                </Link>
              }
            />
          </div>
        </div>
      </section>

      {/* Interactive AgentState & Reduced Motion */}
      <section
        aria-label={w6.designSystem.motionSection}
        className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-6"
      >
        <div className="flex min-w-0 flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0">
            <h2 className="text-[16px] font-semibold tracking-tight text-[var(--k-text)]">
              {w6.designSystem.motionSection}
            </h2>
            <p className="mt-0.5 text-[12.5px] text-[var(--k-text-muted)]">
              Switch live agent execution states and inspect reduced-motion timing tokens.
            </p>
          </div>

          <button
            type="button"
            aria-pressed={simulateReduced}
            onClick={() => setSimulateReduced((v) => !v)}
            className="inline-flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)]"
          >
            <span>
              {simulateReduced ? "Reduced motion: Simulated ON" : "Simulate reduced motion"}
            </span>
          </button>
        </div>

        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-3 text-[12.5px]"
        >
          <span className="text-[var(--k-text-secondary)]">
            {effectiveReduced
              ? w6.designSystem.reducedMotionNotice
              : `Standard motion active (base ${duration.base * 1000}ms, fast ${duration.fast * 1000}ms).`}
          </span>
          <Badge tone={effectiveReduced ? "warning" : "success"}>
            {effectiveReduced ? "reduced-motion" : "full-motion"}
          </Badge>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          <div className="min-w-0 space-y-2 lg:col-span-2">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {AGENT_STATES.map((item) => {
                const active = selectedState === item.state;
                return (
                  <button
                    key={item.state}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedState(item.state)}
                    className={`flex min-h-[44px] items-center justify-between rounded-xl border px-3 py-2 text-left text-[13px] font-medium transition-colors ${
                      active
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                        : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    <span className="truncate">{item.label}</span>
                    <span className="font-mono text-[11px]">{item.state}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            data-testid="agent-state-preview"
            className="flex min-w-0 flex-col justify-between gap-3 rounded-[14px] border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-4 shadow-[var(--k-shadow-xs)]"
          >
            <div className="font-mono text-[11px] tracking-wider text-[var(--k-text-muted)] uppercase">
              Active State Specimen
            </div>
            <div className="flex items-center gap-3 text-[15px] font-semibold text-[var(--k-text)]">
              <AgentState
                state={selectedState}
                label={`${activeStateMeta.label} (${selectedState})`}
                reducedMotion={effectiveReduced}
              />
            </div>
            <p className="text-[12.5px] text-[var(--k-text-muted)]">
              {activeStateMeta.description}
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}

export default W6DesignSystemPage;
