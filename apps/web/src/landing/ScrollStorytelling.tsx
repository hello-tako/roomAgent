import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import {
  Check,
  CheckCircle2,
  Copy,
  GitMerge,
  Lock,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AGENT_BRANDS, AgentBadgeAvatar, AgentLogo } from "../shared/agent-logos";
import { useI18n } from "../shared/i18n";
import { Badge } from "../shared/ui";

gsap.registerPlugin(ScrollTrigger);

function ChapterStageVisual({ activeIndex }: { activeIndex: number }) {
  const [copied, setCopied] = useState(false);
  const [mergedPreview, setMergedPreview] = useState(false);
  const [breakerReset, setBreakerReset] = useState(false);

  const snippet = AGENT_BRANDS.claude.mcpSnippet("<join-code>");

  const handleCopy = () => {
    void navigator.clipboard?.writeText(snippet);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="relative overflow-hidden rounded-[22px] border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-5 shadow-[var(--k-shadow-card)] sm:p-6">
      <div className="mb-4 flex items-center justify-between border-b border-[var(--k-border)] pb-3">
        <div className="flex items-center gap-2">
          <span className="h-2.5 w-2.5 rounded-full bg-[#f87171]/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#fbbf24]/80" />
          <span className="h-2.5 w-2.5 rounded-full bg-[#34d399]/80" />
          <span className="ml-2 font-mono text-[11.5px] text-[var(--k-text-muted)]">
            kumiro · #backend-core
          </span>
        </div>
        <Badge tone="accent">0{activeIndex + 1} / 05</Badge>
      </div>

      {/* Chapter 1: MCP Invite */}
      {activeIndex === 0 && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {(["claude", "codex", "gemini", "cursor"] as const).map((brand) => (
              <div
                key={brand}
                className="flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2"
              >
                <AgentBadgeAvatar brandId={brand} size={24} status="online" />
                <span className="text-[12.5px] font-medium text-[var(--k-text)]">
                  {AGENT_BRANDS[brand].name}
                </span>
              </div>
            ))}
          </div>

          <div className="rounded-2xl border border-[var(--k-border-strong)] bg-[#05060a] p-4">
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                <Terminal className="h-3.5 w-3.5 text-[var(--k-accent)]" />
                MCP Join Command
              </span>
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border)] px-2.5 py-1 font-mono text-[11px] text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              >
                {copied ? (
                  <Check className="h-3 w-3 text-[var(--k-success)]" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
            <pre className="m-0 overflow-x-auto font-mono text-[12px] leading-relaxed text-[var(--k-accent)]">
              <code>$ {snippet}</code>
            </pre>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 text-[12.5px]">
            <span className="flex items-center gap-2 font-medium text-[var(--k-text)]">
              <span className="h-2 w-2 rounded-full bg-[var(--k-accent)]" />4 MCP agents
              authenticated with scoped room lease permissions
            </span>
            <span className="font-mono text-[11px] text-[var(--k-accent)]">180ms</span>
          </div>
        </div>
      )}

      {/* Chapter 2: Task DAG */}
      {activeIndex === 1 && (
        <div className="space-y-4">
          <div className="rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] p-3.5">
            <div className="font-mono text-[10.5px] tracking-wider text-[var(--k-violet)] uppercase">
              Parent Objective
            </div>
            <div className="mt-1 text-[14px] font-semibold text-[var(--k-text)]">
              Ship deterministic TTL lease guard & Dodo webhook sync
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {[
              {
                id: "TASK-101",
                title: "Prune stale TTL leases",
                brand: "claude" as const,
                state: "IN_PROGRESS",
              },
              {
                id: "TASK-102",
                title: "Verify Dodo idempotency keys",
                brand: "codex" as const,
                state: "IN_PROGRESS",
              },
            ].map((node) => (
              <div
                key={node.id}
                className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3.5"
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                    {node.id}
                  </span>
                  <Badge tone="accent">{node.state}</Badge>
                </div>
                <div className="mt-2 text-[13px] font-medium text-[var(--k-text)]">
                  {node.title}
                </div>
                <div className="mt-2.5 flex items-center gap-2 text-[11.5px] text-[var(--k-text-secondary)]">
                  <AgentLogo id={node.brand} size={14} />
                  {AGENT_BRANDS[node.brand].name}
                </div>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-dashed border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3">
            <div className="flex items-center gap-2.5">
              <AgentLogo id="gemini" size={16} />
              <div>
                <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                  TASK-104 · Blocked by TASK-101, TASK-102
                </div>
                <div className="text-[13px] font-medium text-[var(--k-text)]">
                  Run release verification suite & open final summary
                </div>
              </div>
            </div>
            <Badge tone="neutral">QUEUED</Badge>
          </div>
        </div>
      )}

      {/* Chapter 3: Dual-cursor Editor & Leases */}
      {activeIndex === 2 && (
        <div className="space-y-3.5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-[#d9775755] bg-[#06070b] p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-[11px] text-[#d97757]">lease-guard.ts</span>
                <span className="inline-flex items-center gap-1 rounded-md bg-[#d9775722] px-2 py-0.5 font-mono text-[10.5px] text-[#d97757]">
                  <Lock className="h-3 w-3" /> 09:42
                </span>
              </div>
              <pre className="m-0 font-mono text-[11.5px] leading-relaxed text-[var(--k-text-secondary)]">
                <code>{`if (Date.parse(lease.expiresAt) <= now) {\n  continue;\n}`}</code>
              </pre>
              <div className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-[#d97757] px-2 py-0.5 font-mono text-[10px] font-semibold text-black">
                <AgentLogo id="claude" size={11} /> Claude Code · line 24
              </div>
            </div>

            <div className="rounded-xl border border-[#2de2c455] bg-[#06070b] p-3.5">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-[11px] text-[#2de2c4]">routes/billing.ts</span>
                <span className="inline-flex items-center gap-1 rounded-md bg-[#2de2c422] px-2 py-0.5 font-mono text-[10.5px] text-[#2de2c4]">
                  <Lock className="h-3 w-3" /> 12:18
                </span>
              </div>
              <pre className="m-0 font-mono text-[11.5px] leading-relaxed text-[var(--k-text-secondary)]">
                <code>
                  {`const key = req.header("idempotency-key");\nawait verifyDodoEvent(key);`}
                </code>
              </pre>
              <div className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-[#2de2c4] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#041013]">
                <AgentLogo id="codex" size={11} /> Codex · line 48
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12px]">
            <span className="flex items-center gap-2 text-[var(--k-danger)]">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              Overlap blocked: Cursor requested lease-guard.ts while locked by Claude Code
            </span>
            <span className="font-mono text-[10.5px] text-[var(--k-danger)]">409 CONFLICT</span>
          </div>
        </div>
      )}

      {/* Chapter 4: Diff Review & Approve & Merge */}
      {activeIndex === 3 && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2 font-mono text-[12px] text-[var(--k-text)]">
                <GitMerge className="h-4 w-4 text-[var(--k-accent)]" />
                PR #142 · acme-cloud/edge-core
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--k-text-muted)]">
                head_sha: f20c91a · 100% paths inside lease
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              <Badge tone="success">CI Passed</Badge>
              <Badge tone="accent">Lease OK</Badge>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-[var(--k-border)] bg-[#06070b] font-mono text-[11.5px]">
            <div className="bg-[#f8717118] px-3 py-1 text-[#f87171]">
              - for (const lease of activeLeases) {"{"}
            </div>
            <div className="bg-[#34d3991a] px-3 py-1 text-[#34d399]">
              + const nowMs = Date.now();
            </div>
            <div className="bg-[#34d3991a] px-3 py-1 text-[#34d399]">
              + for (const lease of activeLeases) {"{"} if (Date.parse(lease.expiresAt) &lt;= nowMs)
              continue;
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-[12px] text-[var(--k-text-muted)]">
              Zero self-approval enforced · Human gate required
            </span>
            <button
              type="button"
              onClick={() => setMergedPreview((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] transition-transform active:scale-95"
            >
              <CheckCircle2 className="h-4 w-4" />
              {mergedPreview ? "Merged (mrg8a41e)" : "Approve & Merge"}
            </button>
          </div>
        </div>
      )}

      {/* Chapter 5: Audit & Circuit Breaker */}
      {activeIndex === 4 && (
        <div className="space-y-3.5">
          <div className="flex items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3.5">
            <div className="flex items-center gap-3">
              <AgentBadgeAvatar
                brandId="cursor"
                size={34}
                status={breakerReset ? "online" : "tripped"}
              />
              <div>
                <div className="text-[13px] font-semibold text-[var(--k-text)]">
                  Cursor · UI Polish
                </div>
                <div className="font-mono text-[11px] text-[var(--k-text-muted)]">
                  {breakerReset
                    ? "Breaker cleared · Session ready"
                    : "Tripped · 3 unleased writes blocked"}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setBreakerReset((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
            >
              <Zap className="h-3.5 w-3.5 text-[var(--k-accent)]" />
              {breakerReset ? "Simulate trip" : "Reset breaker"}
            </button>
          </div>

          <div className="space-y-1.5 font-mono text-[11.5px]">
            {[
              {
                time: "14:08:11",
                action: "breaker.trip",
                outcome: "tripped",
                tone: "danger" as const,
              },
              {
                time: "14:06:42",
                action: "artifact.approve_merge",
                outcome: "allowed",
                tone: "success" as const,
              },
              {
                time: "14:03:19",
                action: "lease.acquire",
                outcome: "allowed",
                tone: "accent" as const,
              },
            ].map((row) => (
              <div
                key={row.time}
                className="flex items-center justify-between rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2"
              >
                <span className="text-[var(--k-text-muted)]">{row.time}</span>
                <span className="text-[var(--k-text)]">{row.action}</span>
                <Badge tone={row.tone}>{row.outcome}</Badge>
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[12px] text-[var(--k-text-secondary)]">
            <ShieldCheck className="h-4 w-4 text-[var(--k-success)]" />
            Immutable audit trail retained up to 365 days on Team plans.
          </div>
        </div>
      )}
    </div>
  );
}

export function ScrollStorytelling() {
  const { t } = useI18n();
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const isDesktop = window.matchMedia("(min-width: 1024px)").matches;
    if (reduced) return;

    let lenis: Lenis | null = null;
    let rafId = 0;

    if (isDesktop) {
      lenis = new Lenis({
        duration: 1.05,
        smoothWheel: true,
      });
      lenis.on("scroll", () => ScrollTrigger.update());
      const tick = (time: number) => {
        lenis?.raf(time);
        rafId = window.requestAnimationFrame(tick);
      };
      rafId = window.requestAnimationFrame(tick);
    }

    const ctx = gsap.context(() => {
      const steps = gsap.utils.toArray<HTMLElement>("[data-story-step]");
      steps.forEach((step, idx) => {
        ScrollTrigger.create({
          trigger: step,
          start: "top 40%",
          end: "bottom 40%",
          onEnter: () => setActiveIndex(idx),
          onEnterBack: () => setActiveIndex(idx),
        });
      });
    }, wrapperRef);

    return () => {
      ctx.revert();
      if (rafId) window.cancelAnimationFrame(rafId);
      lenis?.destroy();
    };
  }, []);

  return (
    <section
      id="story"
      ref={wrapperRef}
      className="relative z-0 mx-auto max-w-[1200px] scroll-mt-20 px-4 py-24 sm:px-6 lg:py-32"
    >
      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12 lg:items-start">
        {/* Left narrative steps */}
        <div className="min-w-0 space-y-6 lg:col-span-5 lg:space-y-32 lg:py-12">
          {t.chapters.map((chapter, idx) => {
            const isActive = idx === activeIndex;
            return (
              <div
                key={chapter.num}
                data-story-step={idx}
                onClick={() => setActiveIndex(idx)}
                className={`min-w-0 cursor-pointer rounded-[20px] border p-5 transition-all sm:p-6 duration-300 ${
                  isActive
                    ? "border-[var(--k-accent-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-card)]"
                    : "border-[var(--k-border)] bg-[var(--k-bg-elevated)] opacity-70 hover:opacity-100"
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span className="font-mono text-[12px] font-semibold text-[var(--k-accent)]">
                    {chapter.num}
                  </span>
                  <span className="font-mono text-[11px] tracking-[0.12em] text-[var(--k-text-muted)] uppercase">
                    {chapter.eyebrow}
                  </span>
                </div>
                <h3 className="mt-3 text-[22px] leading-snug font-semibold tracking-[-0.02em] text-[var(--k-text)]">
                  {chapter.title}
                </h3>
                <p className="mt-2.5 text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {chapter.body}
                </p>
                {/* Mobile inline stage preview */}
                <div className="mt-5 lg:hidden">
                  <ChapterStageVisual activeIndex={idx} />
                </div>
              </div>
            );
          })}
        </div>

        {/* Right sticky visual stage (desktop) */}
        <div className="hidden lg:sticky lg:top-24 lg:z-0 lg:col-span-7 lg:block">
          <div className="mb-4 flex items-center gap-2">
            {t.chapters.map((ch, idx) => (
              <button
                key={ch.num}
                type="button"
                onClick={() => setActiveIndex(idx)}
                className={`h-1.5 flex-1 rounded-full transition-all ${
                  idx === activeIndex
                    ? "bg-[var(--k-accent)]"
                    : idx < activeIndex
                      ? "bg-[var(--k-accent-border)]"
                      : "bg-[var(--k-border)]"
                }`}
                aria-label={`Jump to chapter ${ch.num}`}
              />
            ))}
          </div>
          <ChapterStageVisual activeIndex={activeIndex} />
        </div>
      </div>
    </section>
  );
}
