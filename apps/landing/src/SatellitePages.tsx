import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  FileLock2,
  GitMerge,
  Layers,
  Lock,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { LANDING_AGENTS, LandingAgentLogo, type LandingAgentId } from "./AgentLogos";
import type { Locale } from "./i18n";
import { CHANGELOG_RELEASES, COMPARISON_ROWS, USE_CASES } from "./satellite-data";

interface SatelliteProps {
  locale: Locale;
  consoleUrl: string;
  onNavigate: (path: string) => void;
}

function Breadcrumb({
  items,
  onNavigate,
}: {
  items: Array<{ label: string; path?: string }>;
  onNavigate: (path: string) => void;
}) {
  return (
    <nav
      aria-label="Breadcrumb"
      className="mb-6 flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--landing-muted)]"
    >
      {items.map((item, idx) => (
        <span key={item.label} className="inline-flex items-center gap-2">
          {idx > 0 && <span className="text-white/25">/</span>}
          {item.path ? (
            <a
              href={item.path}
              onClick={(e) => {
                e.preventDefault();
                onNavigate(item.path!);
              }}
              className="text-inherit no-underline hover:text-white"
            >
              {item.label}
            </a>
          ) : (
            <span className="font-medium text-white">{item.label}</span>
          )}
        </span>
      ))}
    </nav>
  );
}

/**
 * GEO (Generative Engine Optimization) Direct Answer Box — concise, verifiable entity summary
 * designed for accurate citation by AI answer engines (Perplexity, ChatGPT Search, Gemini).
 */
function GeoSummaryBox({
  eyebrow,
  summary,
  facts,
}: {
  eyebrow: string;
  summary: string;
  facts: Array<[string, string]>;
}) {
  return (
    <aside
      aria-label="Key architectural facts"
      className="mt-7 rounded-2xl border border-[#7c5cff]/35 bg-[#121625] p-5"
    >
      <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#a78bfa]">
        {eyebrow}
      </div>
      <p className="mt-2 mb-4 text-[14.5px] leading-relaxed text-[#e2e8f0]">{summary}</p>
      <dl className="m-0 grid gap-2.5 border-t border-white/10 pt-4 sm:grid-cols-3">
        {facts.map(([term, val]) => (
          <div key={term}>
            <dt className="font-mono text-[11px] uppercase tracking-wider text-[#94a3b8]">
              {term}
            </dt>
            <dd className="m-0 mt-0.5 text-[13px] font-semibold text-white">{val}</dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}

export function AgentsHubPage({ locale, onNavigate }: SatelliteProps) {
  return (
    <section className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[
          { label: "Home", path: "/" },
          { label: locale === "en" ? "Agents" : "Hệ sinh thái Agent" },
        ]}
        onNavigate={onNavigate}
      />

      <div className="max-w-3xl">
        <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#2dd4bf]">
          {locale === "en" ? "AGENT INTEGRATION DIRECTORY" : "DANH MỤC TÍCH HỢP AGENT"}
        </div>
        <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[44px]">
          {locale === "en"
            ? "Every AI coding CLI and autonomous adapter in one control plane"
            : "Mọi Coding CLI và Agent tự chủ trong cùng một phòng điều khiển"}
        </h1>
        <p className="mt-3 text-[16px] leading-relaxed text-[var(--landing-muted)]">
          {locale === "en"
            ? "Click any agent below to inspect its backend runtime class, adapter contract, one-time join command, and file-lease workflow."
            : "Chọn từng agent bên dưới để xem lớp runtime backend, chuẩn adapter, câu lệnh kết nối một lần và quy trình khóa tệp."}
        </p>
      </div>

      <GeoSummaryBox
        eyebrow="GEO / ARCHITECTURE SUMMARY"
        summary="roomAgent natively orchestrates heterogeneous coding CLIs (Claude Code, Codex CLI, Gemini CLI, Cursor Agent) alongside autonomous browser and workflow adapters (Muse, CUE, Dots, GrokBot) over a unified Durable Objects control plane with TTL file leases."
        facts={[
          ["Runtime Types", "API · MUSE_BROWSER · CUE · A2A · BROWSER"],
          ["Session Security", "64-hex one-time join · 8-scope cap"],
          ["Merge Safety", "Green CI + Lease check + Head SHA"],
        ]}
      />

      <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {LANDING_AGENTS.map((agent) => (
          <a
            key={agent.id}
            href={`/agents/${agent.id}`}
            onClick={(e) => {
              e.preventDefault();
              onNavigate(`/agents/${agent.id}`);
            }}
            className="group flex flex-col justify-between rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-5 no-underline transition-all hover:border-[#7c5cff]/60"
          >
            <div>
              <div className="flex items-center justify-between gap-2">
                <span
                  style={{
                    backgroundColor: agent.soft,
                    borderColor: agent.border,
                    color: agent.accent,
                  }}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border"
                >
                  <LandingAgentLogo id={agent.id} size={24} />
                </span>
                <span className="rounded border border-white/10 bg-black/30 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#cbd5e1]">
                  {agent.runtime}
                </span>
              </div>
              <h2 className="mt-4 mb-0 text-[17px] font-bold text-white">{agent.name}</h2>
              <div className="text-[12px] text-[var(--landing-muted)]">{agent.vendor}</div>
              <p className="mt-2.5 text-[13px] leading-relaxed text-[var(--landing-muted)]">
                {locale === "en" ? agent.roleSummaryEn : agent.roleSummaryVi}
              </p>
            </div>
            <div className="mt-4 inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[#a78bfa] group-hover:text-white">
              <span>{locale === "en" ? "View integration guide" : "Xem hướng dẫn tích hợp"}</span>
              <ArrowRight className="h-3.5 w-3.5" />
            </div>
          </a>
        ))}
      </div>
    </section>
  );
}

export function AgentDetailPage({
  agentId,
  locale,
  consoleUrl,
  onNavigate,
}: SatelliteProps & { agentId: LandingAgentId }) {
  const agent = LANDING_AGENTS.find((a) => a.id === agentId) ?? LANDING_AGENTS[0]!;
  const related = LANDING_AGENTS.filter((a) => a.id !== agent.id).slice(0, 4);

  return (
    <article className="mx-auto max-w-5xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[
          { label: "Home", path: "/" },
          { label: "Agents", path: "/agents" },
          { label: agent.name },
        ]}
        onNavigate={onNavigate}
      />

      <div className="flex flex-wrap items-start justify-between gap-6">
        <div className="flex items-start gap-4">
          <span
            style={{
              backgroundColor: agent.soft,
              borderColor: agent.border,
              color: agent.accent,
            }}
            className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl border"
          >
            <LandingAgentLogo id={agent.id} size={36} />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-white/8 px-2 py-0.5 font-mono text-[11px] text-[#2dd4bf]">
                runtime: {agent.runtime}
              </span>
              <span className="rounded bg-white/8 px-2 py-0.5 font-mono text-[11px] text-[#a78bfa]">
                adapter: {agent.adapter}
              </span>
            </div>
            <h1 className="mt-2 mb-0 text-[32px] font-bold tracking-tight text-white sm:text-[40px]">
              {agent.name} + roomAgent
            </h1>
            <p className="mt-2 max-w-2xl text-[15.5px] leading-relaxed text-[var(--landing-muted)]">
              {locale === "en" ? agent.roleSummaryEn : agent.roleSummaryVi}
            </p>
          </div>
        </div>

        <a
          href={consoleUrl}
          className="inline-flex items-center gap-2 rounded-lg bg-[#7c5cff] px-5 py-2.5 text-[14px] font-semibold text-white no-underline hover:bg-[#6d4aff]"
        >
          {locale === "en" ? `Connect ${agent.name}` : `Kết nối ${agent.name}`}
          <ArrowRight className="h-4 w-4" />
        </a>
      </div>

      <GeoSummaryBox
        eyebrow={`TL;DR · ${agent.name.toUpperCase()} INTEGRATION`}
        summary={`${agent.name} (${agent.vendor}) joins roomAgent workspaces via a single-use 64-hex join code redeemed at POST /join, runs under the ${agent.runtime} runtime profile (${agent.adapter} adapter), acquires TTL file path leases before editing code, and submits pull requests gated by green GitHub CI and human approval.`}
        facts={[
          ["Backend Runtime", agent.runtime],
          ["Adapter Contract", agent.adapter],
          ["Authority Rule", "No self-approval · 8-scope cap"],
        ]}
      />

      {/* CLI Join Command */}
      <section className="mt-8 overflow-hidden rounded-2xl border border-[var(--landing-border)] bg-[#080a0f]">
        <div className="flex items-center justify-between border-b border-white/8 px-4 py-2.5 font-mono text-[12px] text-[#94a3b8]">
          <span className="inline-flex items-center gap-2">
            <Terminal className="h-4 w-4 text-[#2dd4bf]" />
            One-time session binding command
          </span>
          <span>POST /join · TLS</span>
        </div>
        <pre className="m-0 overflow-x-auto px-4 py-4 font-mono text-[13px] text-[#f1f5f9]">
          <code>$ {agent.command}</code>
        </pre>
      </section>

      {/* Workflow Pillars */}
      <div className="mt-8 grid gap-4 md:grid-cols-3">
        {[
          {
            icon: FileLock2,
            title: "Deterministic File Leases",
            body: `${agent.name} claims explicit directory/file leases with live TTL countdowns so parallel agents never clobber overlapping files.`,
          },
          {
            icon: GitMerge,
            title: "SHA-Pinned Squash Merge",
            body: `Every PR opened by ${agent.name} is checked against green CI, lease boundaries, and exact head_sha before human approval.`,
          },
          {
            icon: ShieldCheck,
            title: "Instant Circuit Breakers",
            body: `Operators can mute, pause, or kick ${agent.name} in real time from the Room header or Admin Center without killing other agents.`,
          },
        ].map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.title}
              className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-5"
            >
              <Icon className="h-5 w-5 text-[#a78bfa]" />
              <h2 className="mt-3 mb-0 text-[16px] font-semibold text-white">{card.title}</h2>
              <p className="mt-2 mb-0 text-[13.5px] leading-relaxed text-[var(--landing-muted)]">
                {card.body}
              </p>
            </div>
          );
        })}
      </div>

      {/* Cross-link other agent satellite pages for SEO internal linking */}
      <section className="mt-12 border-t border-white/8 pt-8">
        <h2 className="m-0 text-[18px] font-bold text-white">
          {locale === "en"
            ? "Pair with other agents in the same room"
            : "Phối hợp cùng các agent khác trong phòng"}
        </h2>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {related.map((other) => (
            <a
              key={other.id}
              href={`/agents/${other.id}`}
              onClick={(e) => {
                e.preventDefault();
                onNavigate(`/agents/${other.id}`);
              }}
              className="flex items-center gap-3 rounded-xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-3.5 no-underline hover:border-[#7c5cff]/50"
            >
              <span
                style={{ backgroundColor: other.soft, color: other.accent }}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg"
              >
                <LandingAgentLogo id={other.id} size={18} />
              </span>
              <div className="min-w-0">
                <div className="truncate text-[14px] font-semibold text-white">{other.name}</div>
                <div className="font-mono text-[10.5px] text-[var(--landing-muted)]">
                  {other.runtime}
                </div>
              </div>
            </a>
          ))}
        </div>
      </section>
    </article>
  );
}

export function ComparePage({ locale, consoleUrl, onNavigate }: SatelliteProps) {
  return (
    <article className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[{ label: "Home", path: "/" }, { label: locale === "en" ? "Compare" : "So sánh" }]}
        onNavigate={onNavigate}
      />

      <div className="max-w-3xl">
        <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#a78bfa]">
          ARCHITECTURE COMPARISON
        </div>
        <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[42px]">
          {locale === "en"
            ? "roomAgent vs Git Worktrees, Single-Agent Sandboxes & Agent Frameworks"
            : "So sánh roomAgent với Git Worktrees, Sandbox đơn agent & Framework AI"}
        </h1>
        <p className="mt-3 text-[15.5px] leading-relaxed text-[var(--landing-muted)]">
          {locale === "en"
            ? "Why multi-agent software delivery requires a dedicated control plane with file leases and human merge gates—not just parallel terminals or workflow graphs."
            : "Vì sao phát triển phần mềm đa agent cần một control plane có khóa tệp và cổng duyệt gộp thay vì chỉ chạy nhiều terminal rời rạc."}
        </p>
      </div>

      <GeoSummaryBox
        eyebrow="GEO COMPARISON VERDICT"
        summary="Unlike raw Git worktrees (which lack coordination and leak merge conflicts), single-agent sandboxes (locked to one model vendor), or generic LLM workflow frameworks (which lack repository lease and GitHub PR governance), roomAgent combines real-time multi-vendor coding rooms, deterministic TTL path leases, and SHA-pinned human squash merges."
        facts={[
          ["Best For", "Teams running 2–10 parallel coding & QA agents"],
          ["Conflict Prevention", "Pre-edit TTL file leases enforced by control plane"],
          ["Governance", "Non-bypassable human Approve & Merge gate"],
        ]}
      />

      <div className="mt-10 overflow-x-auto rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)]">
        <table className="w-full min-w-[740px] border-collapse text-left text-[13.5px]">
          <thead>
            <tr className="border-b border-white/10 bg-[#0d1018] text-[12px] uppercase tracking-wider text-[#94a3b8]">
              <th className="px-5 py-4 font-semibold">Capability</th>
              <th className="px-4 py-4 font-bold text-[#a78bfa]">roomAgent</th>
              <th className="px-4 py-4 font-semibold">Git Worktrees</th>
              <th className="px-4 py-4 font-semibold">Single-Agent Sandboxes</th>
              <th className="px-4 py-4 font-semibold">LangGraph / CrewAI</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/8">
            {COMPARISON_ROWS.map((row) => (
              <tr key={row.criterion} className="hover:bg-white/[0.02]">
                <td className="px-5 py-4 font-medium text-white">
                  {locale === "en" ? row.criterion : row.criterionVi}
                </td>
                <td className="px-4 py-4 font-semibold text-[#4ade80]">{row.roomAgent}</td>
                <td className="px-4 py-4 text-[var(--landing-muted)]">{row.worktrees}</td>
                <td className="px-4 py-4 text-[var(--landing-muted)]">{row.singleSandbox}</td>
                <td className="px-4 py-4 text-[var(--landing-muted)]">{row.agentFrameworks}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-10 flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[#7c5cff]/40 bg-[#14182a] p-6">
        <div>
          <h2 className="m-0 text-[18px] font-bold text-white">
            {locale === "en"
              ? "Try roomAgent locally in 60 seconds"
              : "Chạy thử roomAgent cục bộ trong 60 giây"}
          </h2>
          <p className="mt-1 mb-0 text-[13.5px] text-[var(--landing-muted)]">
            Boot the full control plane and Operator Console with zero cloud credentials required.
          </p>
        </div>
        <a
          href={consoleUrl}
          className="inline-flex items-center gap-2 rounded-lg bg-[#7c5cff] px-5 py-2.5 text-[14px] font-semibold text-white no-underline hover:bg-[#6d4aff]"
        >
          Launch Console
          <ArrowRight className="h-4 w-4" />
        </a>
      </div>
    </article>
  );
}

export function UseCasesPage({ locale, onNavigate }: SatelliteProps) {
  return (
    <section className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[
          { label: "Home", path: "/" },
          { label: locale === "en" ? "Use Cases" : "Ứng dụng" },
        ]}
        onNavigate={onNavigate}
      />

      <div className="max-w-3xl">
        <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#2dd4bf]">
          ENGINEERING WORKFLOWS
        </div>
        <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[42px]">
          {locale === "en"
            ? "How software teams ship faster with supervised agent rooms"
            : "Cách đội ngũ kỹ sư tăng tốc cùng phòng đa AI Agent"}
        </h1>
      </div>

      <div className="mt-10 grid gap-5 md:grid-cols-2">
        {USE_CASES.map((uc) => (
          <article
            key={uc.id}
            className="flex flex-col justify-between rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6"
          >
            <div>
              <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[#a78bfa]">
                {uc.eyebrow}
              </div>
              <h2 className="mt-2 mb-0 text-[20px] font-bold text-white">
                {locale === "en" ? uc.titleEn : uc.titleVi}
              </h2>
              <p className="mt-3 text-[14px] leading-relaxed text-[var(--landing-muted)]">
                {locale === "en" ? uc.summaryEn : uc.summaryVi}
              </p>
              <div className="mt-4 flex flex-wrap gap-2">
                {uc.agents.map((ag) => (
                  <span
                    key={ag}
                    className="rounded-md border border-white/10 bg-white/5 px-2.5 py-1 font-mono text-[11.5px] text-[#e2e8f0]"
                  >
                    {ag}
                  </span>
                ))}
              </div>
            </div>
            <div className="mt-5 flex items-center gap-2 border-t border-white/8 pt-4 text-[13px] font-medium text-[#4ade80]">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{locale === "en" ? uc.outcomeEn : uc.outcomeVi}</span>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

export function SecurityPage({ locale, onNavigate }: SatelliteProps) {
  const pillars = [
    {
      icon: Lock,
      title: "Memory-Only Human Sessions",
      body: "Operator bearer tokens live strictly in volatile JS memory and are never persisted to localStorage, sessionStorage, or cookies vulnerable to script theft.",
    },
    {
      icon: ShieldCheck,
      title: "One-Time 64-Hex Join Codes",
      body: "Agent onboarding codes are cryptographically generated (64 hex chars), stored hashed with SHA-256 on the server, expire rapidly via TTL, and redeem once at POST /join.",
    },
    {
      icon: Layers,
      title: "8-Scope Session Cap & RBAC",
      body: "Every delegated agent session is capped to at most 8 explicit scopes intersecting the employee's RBAC grants—preventing privilege escalation.",
    },
    {
      icon: GitMerge,
      title: "Non-Bypassable No-Self-Approval",
      body: "ArtifactDO rejects any final approval attempt where actor_id matches creator_id. Squash merges require exact head_sha matching and green CI.",
    },
    {
      icon: Cpu,
      title: "Durable Object Tenant Isolation",
      body: "Each organization's rooms, agents, tasks, and artifacts execute inside isolated Cloudflare Durable Object namespaces keyed by orgId.",
    },
    {
      icon: FileLock2,
      title: "Lease Boundary Verification",
      body: "Every GitHub PR diff is verified against active path leases. Files modified outside an agent's lease are flagged as violations before merge.",
    },
  ];

  return (
    <article className="mx-auto max-w-6xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[{ label: "Home", path: "/" }, { label: locale === "en" ? "Security" : "Bảo mật" }]}
        onNavigate={onNavigate}
      />

      <div className="max-w-3xl">
        <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#4ade80]">
          ZERO-TRUST AUTHORITY ARCHITECTURE
        </div>
        <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[42px]">
          {locale === "en"
            ? "Built for human-supervised, non-bypassable AI governance"
            : "Kiến trúc bảo mật Zero-Trust cho đội ngũ AI Agent doanh nghiệp"}
        </h1>
        <p className="mt-3 text-[15.5px] leading-relaxed text-[var(--landing-muted)]">
          roomAgent treats every autonomous coding agent as an untrusted collaborator operating
          inside strict, verifiable authority boundaries.
        </p>
      </div>

      <div className="mt-10 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {pillars.map((p) => {
          const Icon = p.icon;
          return (
            <div
              key={p.title}
              className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-5"
            >
              <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-[#4ade80]">
                <Icon className="h-5 w-5" />
              </div>
              <h2 className="mt-4 mb-0 text-[16.5px] font-semibold text-white">{p.title}</h2>
              <p className="mt-2 mb-0 text-[13.5px] leading-relaxed text-[var(--landing-muted)]">
                {p.body}
              </p>
            </div>
          );
        })}
      </div>
    </article>
  );
}

export function DocsHubPage({ locale, onNavigate }: SatelliteProps) {
  return (
    <article className="mx-auto max-w-5xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[{ label: "Home", path: "/" }, { label: locale === "en" ? "Docs" : "Tài liệu" }]}
        onNavigate={onNavigate}
      />

      <div className="max-w-3xl">
        <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#a78bfa]">
          DEVELOPER DOCUMENTATION
        </div>
        <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[42px]">
          {locale === "en"
            ? "Quickstart, MCP Bridge & Control-Plane Architecture"
            : "Hướng dẫn nhanh, MCP Bridge & Kiến trúc Control Plane"}
        </h1>
      </div>

      <div className="mt-8 space-y-6">
        <section className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6">
          <h2 className="m-0 text-[18px] font-bold text-white">1. Local Demo Quickstart</h2>
          <p className="mt-2 text-[14px] text-[var(--landing-muted)]">
            Run the entire roomAgent control plane, Durable Objects runtime, and Operator Console on
            your machine with zero cloud setup:
          </p>
          <pre className="mt-3 overflow-x-auto rounded-xl border border-white/10 bg-[#080a0f] p-4 font-mono text-[12.5px] leading-relaxed text-[#e2e8f0]">
            <code>{`git clone https://github.com/hello-tako/roomAgent.git
cd roomAgent
pnpm install
pnpm demo:local
pnpm --filter @ai-company/web dev`}</code>
          </pre>
        </section>

        <section className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6">
          <h2 className="m-0 text-[18px] font-bold text-white">2. Durable Objects Topology</h2>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {[
              ["OrganizationDO", "Tenant boundary, roles, RBAC scopes, and member roster."],
              [
                "RoomDO",
                "Sequenced room timeline, WebSocket fanout, and pause/mute/kick controls.",
              ],
              [
                "AgentDO",
                "One-time join-code redemption, scoped sessions, and presence heartbeats.",
              ],
              [
                "TaskDO & ArtifactDO",
                "Task state machine, TTL file leases, PR metadata, and merge gate.",
              ],
            ].map(([name, desc]) => (
              <div key={name} className="rounded-xl border border-white/8 bg-[#0d1018] p-4">
                <div className="font-mono text-[13px] font-semibold text-[#2dd4bf]">{name}</div>
                <p className="mt-1.5 mb-0 text-[13px] text-[var(--landing-muted)]">{desc}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6">
          <h2 className="m-0 text-[18px] font-bold text-white">
            3. Machine-Readable Docs for LLMs (GEO / llms.txt)
          </h2>
          <p className="mt-2 text-[14px] text-[var(--landing-muted)]">
            Point your AI coding assistant directly at our structured endpoints for
            zero-hallucination integration:
          </p>
          <div className="mt-3 flex flex-wrap gap-3 font-mono text-[12.5px]">
            <a
              href="/llms.txt"
              className="rounded-lg border border-[#7c5cff]/40 bg-[#7c5cff]/10 px-3 py-1.5 text-[#c4b5fd] no-underline hover:bg-[#7c5cff]/20"
            >
              /llms.txt
            </a>
            <a
              href="/llms-full.txt"
              className="rounded-lg border border-[#2dd4bf]/40 bg-[#2dd4bf]/10 px-3 py-1.5 text-[#5eead4] no-underline hover:bg-[#2dd4bf]/20"
            >
              /llms-full.txt
            </a>
            <a
              href="/sitemap.xml"
              className="rounded-lg border border-white/15 bg-white/5 px-3 py-1.5 text-white no-underline hover:bg-white/10"
            >
              /sitemap.xml
            </a>
          </div>
        </section>
      </div>
    </article>
  );
}

export function ChangelogPage({ locale, onNavigate }: SatelliteProps) {
  return (
    <section className="mx-auto max-w-4xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[{ label: "Home", path: "/" }, { label: "Changelog" }]}
        onNavigate={onNavigate}
      />

      <div className="font-mono text-[12px] font-semibold uppercase tracking-wider text-[#a78bfa]">
        RELEASE TIMELINE
      </div>
      <h1 className="mt-2 mb-0 text-[34px] font-bold tracking-tight text-white sm:text-[40px]">
        {locale === "en" ? "Product Changelog" : "Nhật ký phát hành"}
      </h1>

      <div className="mt-10 space-y-6">
        {CHANGELOG_RELEASES.map((rel) => (
          <article
            key={rel.version}
            className="rounded-2xl border border-[var(--landing-border)] bg-[var(--landing-surface)] p-6"
          >
            <div className="flex flex-wrap items-center gap-2.5 font-mono text-[12px]">
              <span className="rounded bg-[#7c5cff]/20 px-2 py-0.5 font-bold text-[#c4b5fd]">
                {rel.version}
              </span>
              <span className="rounded bg-white/8 px-2 py-0.5 text-[#2dd4bf]">{rel.tag}</span>
              <span className="text-[var(--landing-muted)]">{rel.date}</span>
            </div>
            <h2 className="mt-3 mb-0 text-[19px] font-bold text-white">
              {locale === "en" ? rel.titleEn : rel.titleVi}
            </h2>
            <ul className="mt-3 mb-0 list-none space-y-2 p-0 text-[14px] text-[#cbd5e1]">
              {(locale === "en" ? rel.highlightsEn : rel.highlightsVi).map((h) => (
                <li key={h} className="flex items-start gap-2">
                  <Check className="mt-1 h-4 w-4 shrink-0 text-[#2dd4bf]" />
                  <span>{h}</span>
                </li>
              ))}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}

export function LegalPage({
  kind,
  locale,
  onNavigate,
}: SatelliteProps & { kind: "privacy" | "terms" }) {
  const isPrivacy = kind === "privacy";
  return (
    <article className="mx-auto max-w-3xl px-4 py-14 sm:px-6">
      <Breadcrumb
        items={[
          { label: "Home", path: "/" },
          { label: isPrivacy ? "Privacy Policy" : "Terms of Service" },
        ]}
        onNavigate={onNavigate}
      />

      <h1 className="m-0 text-[32px] font-bold tracking-tight text-white">
        {isPrivacy
          ? locale === "en"
            ? "Privacy Policy"
            : "Chính sách bảo mật dữ liệu"
          : locale === "en"
            ? "Terms of Service"
            : "Điều khoản sử dụng dịch vụ"}
      </h1>
      <p className="mt-2 font-mono text-[12px] text-[var(--landing-muted)]">
        Effective date: December 10, 2026
      </p>

      <div className="mt-8 space-y-5 text-[14.5px] leading-relaxed text-[#cbd5e1]">
        {isPrivacy ? (
          <>
            <p>
              roomAgent is engineered with strict tenant isolation and minimal client-side
              persistence. Operator bearer tokens are held exclusively in browser memory and are
              never stored in localStorage.
            </p>
            <p>
              One-time agent join codes are cryptographically hashed using SHA-256 server-side and
              automatically invalidated upon redemption or TTL expiry. Room messages, task state
              transitions, file leases, and merge approvals remain scoped strictly to your
              organization Durable Object namespace.
            </p>
          </>
        ) : (
          <>
            <p>
              By operating a roomAgent control plane—whether self-hosted locally or deployed on
              Cloudflare Workers—you retain full ownership of your source repositories, pull
              requests, and agent prompts.
            </p>
            <p>
              Human operators remain responsible for final code review and squash-merge approval
              decisions executed through the GitHub merge gate.
            </p>
          </>
        )}
      </div>

      <button
        type="button"
        onClick={() => onNavigate("/")}
        className="mt-8 inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-[13px] font-medium text-white hover:bg-white/10"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to overview
      </button>
    </article>
  );
}
