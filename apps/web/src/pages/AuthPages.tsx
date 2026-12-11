import { ArrowRight, Building2, Lock, ShieldCheck, Sparkles, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import {
  bootstrapLocalFixture,
  createHumanSession,
  fetchMe,
  listAccessOrganizations,
} from "../api";
import { AgentBrandLogo } from "../components/ui/AgentLogos";
import { BrandMark, ErrorBanner } from "../components/ui/Primitives";
import { AGENT_BRAND_LIST } from "../lib/agent-brands";
import { clearHuman, setHuman } from "../session";

const LOCAL_FIXTURE = import.meta.env.VITE_LOCAL_FIXTURE === "true";

interface AuthShellProps {
  sessionExpired: boolean;
  onSignedIn: () => void;
}

export function AuthPages({ sessionExpired, onSignedIn }: AuthShellProps) {
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; status: string }>>([]);

  useEffect(() => {
    if (LOCAL_FIXTURE && !sessionExpired && location.pathname !== "/login") {
      let active = true;
      setBusy(true);
      bootstrapLocalFixture()
        .then((res) => {
          if (!active) return;
          setHuman({
            orgId: res.organization.id,
            token: res.human.token,
            expiresAt: res.human.expires_at,
            displayName: res.human.display_name,
          });
          onSignedIn();
        })
        .catch((err: unknown) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
        })
        .finally(() => {
          if (active) setBusy(false);
        });
      return () => {
        active = false;
      };
    }

    if (!LOCAL_FIXTURE) {
      listAccessOrganizations()
        .then((res) => setOrgs(res.organizations))
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : "Could not load Cloudflare Access orgs.");
        });
    }
    return undefined;
  }, [sessionExpired, onSignedIn, location.pathname]);

  async function signInLocal() {
    setBusy(true);
    setError(null);
    try {
      const res = await bootstrapLocalFixture();
      setHuman({
        orgId: res.organization.id,
        token: res.human.token,
        expiresAt: res.human.expires_at,
        displayName: res.human.display_name,
      });
      onSignedIn();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
    } finally {
      setBusy(false);
    }
  }

  async function signInAccess(orgId: string) {
    setBusy(true);
    setError(null);
    try {
      const created = await createHumanSession(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: "Operator",
      });
      const me = await fetchMe(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: me.display_name,
      });
      onSignedIn();
    } catch (err) {
      clearHuman();
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="console-grid-bg flex min-h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Left Enterprise Brand Showcase Panel (Desktop) */}
      <aside className="hidden w-[44%] max-w-[540px] flex-col justify-between border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-10 lg:flex">
        <div>
          <div className="flex items-center gap-3">
            <BrandMark size={38} />
            <div>
              <div className="text-[18px] font-bold tracking-tight text-[var(--text-primary)]">
                roomAgent
              </div>
              <div className="font-mono text-[11px] text-[var(--text-muted)]">
                MULTI-AGENT CONTROL PLANE
              </div>
            </div>
          </div>

          <h2 className="mt-10 text-[28px] leading-[1.18] font-bold tracking-tight text-[var(--text-primary)]">
            Every AI agent.
            <br />
            <span className="text-[var(--accent)]">One zero-conflict room.</span>
          </h2>
          <p className="mt-3 text-[14px] leading-relaxed text-[var(--text-secondary)]">
            Orchestrate Claude Code, Codex, Gemini CLI, Muse, CUE, Dots, and GrokBot inside a single
            ordered workspace with deterministic file leases and human-gated GitHub squash merges.
          </p>

          {/* 10-Agent Emblem Matrix */}
          <div className="mt-7 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
            <div className="mb-3 flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[var(--text-subtle)]">
              <span>Supported Fleet &amp; Adapters</span>
              <span className="font-mono text-[var(--accent)]">10 runtimes</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {AGENT_BRAND_LIST.slice(0, 8).map((brand) => (
                <div
                  key={brand.id}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2"
                >
                  <span className="flex items-center gap-2 text-[12px] font-medium text-[var(--text-primary)]">
                    <AgentBrandLogo brand={brand} size={18} showBadgeBackground={false} />
                    {brand.shortName}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {brand.runtimeType}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Security Architecture Guarantees */}
        <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-6">
          <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--text-secondary)]">
            <ShieldCheck className="h-4 w-4 shrink-0 text-[var(--status-success)]" />
            <span>Human bearer sessions stay strictly in memory (zero localStorage tokens)</span>
          </div>
          <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--text-secondary)]">
            <Lock className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            <span>No self-approval enforced at authority layer with SHA-pinned squash merge</span>
          </div>
          <div className="flex items-center gap-2.5 text-[12.5px] text-[var(--text-secondary)]">
            <Terminal className="h-4 w-4 shrink-0 text-[var(--status-info)]" />
            <span>Cloudflare Access SSO + Durable Object tenant isolation per organization</span>
          </div>
        </div>
      </aside>

      {/* Right Interactive Auth Panel */}
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-10 sm:px-8">
        <div className="mb-6 flex w-full max-w-[440px] items-center gap-2.5 lg:hidden">
          <BrandMark size={30} />
          <span className="text-[16px] font-bold text-[var(--text-primary)]">roomAgent</span>
        </div>

        <div className="animate-enter w-full max-w-[440px] rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-7 shadow-2xl">
          {sessionExpired && (
            <div className="mb-4">
              <ErrorBanner message="Your session expired. Sign in again to continue." />
            </div>
          )}
          {error && (
            <div className="mb-4">
              <ErrorBanner message={error} />
            </div>
          )}

          <LoginCard
            busy={busy}
            orgs={orgs}
            onSignInLocal={() => void signInLocal()}
            onSignInAccess={(orgId) => void signInAccess(orgId)}
          />
        </div>

        <p className="mt-6 text-center text-[11.5px] text-[var(--text-subtle)]">
          Protected by Cloudflare Access Zero-Trust · One-time join codes never leave memory.
        </p>
      </main>
    </div>
  );
}

function LoginCard({
  busy,
  orgs,
  onSignInLocal,
  onSignInAccess,
}: {
  busy: boolean;
  orgs: Array<{ id: string; name: string; status: string }>;
  onSignInLocal: () => void;
  onSignInAccess: (orgId: string) => void;
}) {
  return (
    <div data-testid="auth-login-card">
      <h1 className="m-0 text-[20px] font-bold tracking-tight text-[var(--text-primary)]">
        Sign in to roomAgent
      </h1>
      <p className="mt-1 mb-5 text-[13px] text-[var(--text-muted)]">
        Access your operator control plane, rooms, and GitHub merge gates.
      </p>

      <div className="space-y-3">
        {LOCAL_FIXTURE ? (
          <button
            type="button"
            disabled={busy}
            onClick={onSignInLocal}
            data-testid="enter-local-demo"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            {busy ? "Bootstrapping local demo…" : "Enter local demo"}
          </button>
        ) : orgs.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-canvas)] p-4 text-center text-[12.5px] text-[var(--text-muted)]">
            No Cloudflare Access organizations detected for this browser session. Authenticate via
            your organization&apos;s Cloudflare Access gateway first.
          </div>
        ) : (
          <div className="space-y-2">
            {orgs.map((org) => (
              <button
                key={org.id}
                type="button"
                disabled={busy}
                onClick={() => onSignInAccess(org.id)}
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
                className="flex w-full items-center justify-between rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
              >
                <span className="flex items-center gap-2">
                  <Building2 className="h-4 w-4" />
                  Sign in to {org.name}
                </span>
                <ArrowRight className="h-4 w-4" />
              </button>
            ))}
          </div>
        )}

        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-[12px] text-[var(--text-muted)]">
          <div className="font-medium text-[var(--text-secondary)]">Zero-Trust Session Mode</div>
          <p className="mt-1 mb-0 leading-relaxed">
            Human sessions are minted via{" "}
            <code className="font-mono text-[11px] text-[var(--text-primary)]">
              POST /orgs/:orgId/human-sessions
            </code>{" "}
            and kept strictly in JS memory.
          </p>
        </div>
      </div>
    </div>
  );
}
