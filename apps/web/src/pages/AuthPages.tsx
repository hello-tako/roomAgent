import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  GitBranch,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  bootstrapLocalFixture,
  createHumanSession,
  fetchMe,
  listAccessOrganizations,
} from "../api";
import { AgentBrandLogo } from "../components/ui/AgentLogos";
import { BrandMark, ErrorBanner } from "../components/ui/Primitives";
import { AGENT_BRAND_LIST, type AgentBrandId } from "../lib/agent-brands";
import { clearHuman, setHuman } from "../session";

const SIGNUP_ENABLED = import.meta.env.VITE_ENABLE_SIGNUP === "true";

const LOCAL_FIXTURE = import.meta.env.VITE_LOCAL_FIXTURE === "true";

export type AuthView = "login" | "signup" | "forgot-password";

interface AuthShellProps {
  view: AuthView;
  sessionExpired: boolean;
  onSignedIn: () => void;
}

export function AuthPages(props: AuthShellProps) {
  if (props.view !== "login" && !SIGNUP_ENABLED) {
    return (
      <main className="p-8 text-center">
        <h1>Hiện chỉ dùng theo lời mời</h1>
        <Link to="/login">Đăng nhập</Link>
      </main>
    );
  }
  return <AuthFlow {...props} />;
}

function AuthFlow({ view, sessionExpired, onSignedIn }: AuthShellProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; status: string }>>([]);

  // Auto-bootstrap local fixture only on root "/" when not explicitly visiting /login, /signup, or /forgot-password
  useEffect(() => {
    const isExplicitAuthRoute =
      location.pathname === "/login" ||
      location.pathname === "/signup" ||
      location.pathname === "/forgot-password";

    if (LOCAL_FIXTURE && !sessionExpired && !isExplicitAuthRoute) {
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

  async function signInLocal(redirectTo?: string) {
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
      if (redirectTo) {
        void navigate(redirectTo, { replace: true });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
    } finally {
      setBusy(false);
    }
  }

  async function signInAccess(orgId: string, redirectTo?: string) {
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
      if (redirectTo) {
        void navigate(redirectTo, { replace: true });
      }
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
        {/* Top Auth Route Switcher */}
        <div className="mb-6 flex w-full max-w-[440px] items-center justify-between">
          <div className="flex items-center gap-2.5 lg:hidden">
            <BrandMark size={30} />
            <span className="text-[16px] font-bold text-[var(--text-primary)]">roomAgent</span>
          </div>
          <nav
            aria-label="Authentication views"
            className="ml-auto flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[12px]"
          >
            <Link
              to="/login"
              data-testid="auth-nav-login"
              className={`rounded-md px-2.5 py-1 font-medium no-underline transition-colors ${
                view === "login"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              Sign in
            </Link>
            {SIGNUP_ENABLED && (
              <Link
                to="/signup"
                data-testid="auth-nav-signup"
                className={`rounded-md px-2.5 py-1 font-medium no-underline transition-colors ${
                  view === "signup"
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Create workspace
              </Link>
            )}
            {SIGNUP_ENABLED && (
              <Link
                to="/forgot-password"
                data-testid="auth-nav-forgot"
                className={`rounded-md px-2.5 py-1 font-medium no-underline transition-colors ${
                  view === "forgot-password"
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                Recovery
              </Link>
            )}
          </nav>
        </div>

        <div className="animate-enter w-full max-w-[440px] rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-7 shadow-2xl">
          {sessionExpired && (
            <div className="mb-4">
              <ErrorBanner message="Your session expired (401 / NO_JWT). Sign in again to continue." />
            </div>
          )}
          {error && (
            <div className="mb-4">
              <ErrorBanner message={error} />
            </div>
          )}

          {view === "login" && (
            <LoginCard
              busy={busy}
              orgs={orgs}
              onSignInLocal={() => void signInLocal("/")}
              onSignInAccess={(orgId) => void signInAccess(orgId, "/")}
            />
          )}

          {view === "signup" && (
            <SignupCard
              busy={busy}
              onLaunchWorkspace={() => void signInLocal("/onboarding")}
              orgs={orgs}
              onSignInAccess={(orgId) => void signInAccess(orgId, "/onboarding")}
            />
          )}

          {view === "forgot-password" && (
            <ForgotPasswordCard onBackToLogin={() => void navigate("/login")} />
          )}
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
  const [authTab, setAuthTab] = useState<"sso" | "email">("sso");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [emailNotice, setEmailNotice] = useState<string | null>(null);

  function handleEmailSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !email.includes("@")) {
      setEmailNotice("Enter a valid work email address.");
      return;
    }
    if (password.length < 8) {
      setEmailNotice("Password must be at least 8 characters.");
      return;
    }
    setEmailNotice(
      "Direct password sign-in is queued for backend identity provider integration (see docs/design/api-requests.md). Use Cloudflare Access SSO or Local Demo below to enter immediately.",
    );
  }

  return (
    <div data-testid="auth-login-card">
      <h1 className="m-0 text-[20px] font-bold tracking-tight text-[var(--text-primary)]">
        Sign in to roomAgent
      </h1>
      <p className="mt-1 mb-5 text-[13px] text-[var(--text-muted)]">
        Access your operator control plane, rooms, and GitHub merge gates.
      </p>

      {/* Auth mode tabs */}
      <div className="mb-5 grid grid-cols-2 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 text-[12.5px]">
        <button
          type="button"
          onClick={() => setAuthTab("sso")}
          className={`rounded-md py-1.5 font-medium transition-colors ${
            authTab === "sso"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          }`}
        >
          Cloudflare SSO / Local
        </button>
        <button
          type="button"
          onClick={() => setAuthTab("email")}
          className={`rounded-md py-1.5 font-medium transition-colors ${
            authTab === "email"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          }`}
        >
          Work Email
        </button>
      </div>

      {authTab === "sso" ? (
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
      ) : (
        <form onSubmit={handleEmailSubmit} className="space-y-3.5">
          <div>
            <label
              htmlFor="login-email"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Work email
            </label>
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="login-email"
                type="email"
                autoComplete="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-3 pl-9 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
              />
            </div>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                htmlFor="login-password"
                className="text-[12px] font-medium text-[var(--text-secondary)]"
              >
                Password
              </label>
              {SIGNUP_ENABLED && (
                <Link
                  to="/forgot-password"
                  className="text-[12px] font-medium text-[var(--accent)] no-underline hover:underline"
                >
                  Forgot password?
                </Link>
              )}
            </div>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="login-password"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                placeholder="••••••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-10 pl-9 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
              />
              <button
                type="button"
                aria-label={showPassword ? "Hide password" : "Show password"}
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {emailNotice && (
            <div
              role="status"
              className="rounded-lg border border-[var(--status-warning-border)] bg-[var(--status-warning-bg)] px-3 py-2 text-[12px] leading-relaxed text-[var(--status-warning-fg)]"
            >
              {emailNotice}
            </div>
          )}

          <button
            type="submit"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="w-full rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
          >
            Continue with email
          </button>

          {LOCAL_FIXTURE && (
            <button
              type="button"
              disabled={busy}
              onClick={onSignInLocal}
              className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              Or enter local demo immediately
            </button>
          )}
        </form>
      )}

      <div className="mt-6 border-t border-[var(--border-subtle)] pt-4 text-center text-[12.5px] text-[var(--text-muted)]">
        {SIGNUP_ENABLED && "New engineering team? "}
        {SIGNUP_ENABLED && (
          <Link
            to="/signup"
            className="font-semibold text-[var(--accent)] no-underline hover:underline"
          >
            Create a workspace
          </Link>
        )}
      </div>
    </div>
  );
}

function SignupCard({
  busy,
  orgs,
  onLaunchWorkspace,
  onSignInAccess,
}: {
  busy: boolean;
  orgs: Array<{ id: string; name: string; status: string }>;
  onLaunchWorkspace: () => void;
  onSignInAccess: (orgId: string) => void;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [orgName, setOrgName] = useState("");
  const [workEmail, setWorkEmail] = useState("");
  const [password, setPassword] = useState("");
  const [repoSlug, setRepoSlug] = useState("acme/platform-monorepo");
  const [selectedAgents, setSelectedAgents] = useState<AgentBrandId[]>([
    "claude",
    "codex",
    "gemini",
  ]);
  const [acceptedTerms, setAcceptedTerms] = useState(true);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const passwordScore =
    (password.length >= 8 ? 1 : 0) +
    (/[A-Z]/.test(password) && /[a-z]/.test(password) ? 1 : 0) +
    (/\d/.test(password) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(password) ? 1 : 0);

  function toggleAgent(id: AgentBrandId) {
    setSelectedAgents((prev) =>
      prev.includes(id)
        ? prev.length > 1
          ? prev.filter((item) => item !== id)
          : prev
        : [...prev, id],
    );
  }

  function handleNextStep(e: React.FormEvent) {
    e.preventDefault();
    setValidationError(null);
    if (!orgName.trim()) {
      setValidationError("Workspace / organization name is required.");
      return;
    }
    if (!workEmail.trim() || !workEmail.includes("@")) {
      setValidationError("Enter a valid work email address.");
      return;
    }
    if (password.length < 8) {
      setValidationError("Create a password with at least 8 characters.");
      return;
    }
    setStep(2);
  }

  function handleCompleteSignup(e: React.FormEvent) {
    e.preventDefault();
    setValidationError(null);
    if (!acceptedTerms) {
      setValidationError("Please accept the security & terms agreement to continue.");
      return;
    }
    setSubmitted(true);
  }

  if (submitted) {
    return (
      <div data-testid="auth-signup-success" className="space-y-4">
        <div className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--status-success-border)] bg-[var(--status-success-bg)] text-[var(--status-success)]">
          <CheckCircle2 className="h-5 w-5" />
        </div>
        <div>
          <h1 className="m-0 text-[19px] font-bold text-[var(--text-primary)]">
            Workspace blueprint ready
          </h1>
          <p className="mt-1 mb-0 text-[13px] leading-relaxed text-[var(--text-muted)]">
            <strong className="text-[var(--text-primary)]">{orgName}</strong> is configured for{" "}
            <span className="font-mono text-[12px] text-[var(--text-primary)]">{repoSlug}</span>{" "}
            with {selectedAgents.length} selected agents. Self-serve SaaS signup API provisioning is
            queued in <code className="font-mono text-[11px]">api-requests.md</code>; launch the
            guided onboarding console below now.
          </p>
        </div>

        {LOCAL_FIXTURE ? (
          <button
            type="button"
            disabled={busy}
            onClick={onLaunchWorkspace}
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
          >
            {busy ? "Launching workspace…" : "Continue to Onboarding Wizard"}
            <ArrowRight className="h-4 w-4" />
          </button>
        ) : orgs[0] ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => onSignInAccess(orgs[0]!.id)}
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90 disabled:opacity-50"
          >
            Open {orgs[0].name} Onboarding
            <ArrowRight className="h-4 w-4" />
          </button>
        ) : (
          <Link
            to="/login"
            className="flex w-full items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2.5 text-[13px] font-semibold text-[var(--text-primary)] no-underline hover:bg-[var(--bg-hover)]"
          >
            Return to Cloudflare Access Sign In
          </Link>
        )}
      </div>
    );
  }

  return (
    <div data-testid="auth-signup-card">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h1 className="m-0 text-[20px] font-bold tracking-tight text-[var(--text-primary)]">
            Create your workspace
          </h1>
          <p className="mt-1 mb-0 text-[12.5px] text-[var(--text-muted)]">
            Step {step} of 2 · {step === 1 ? "Organization & operator" : "Repository & agent stack"}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="h-2 w-6 rounded-full" style={{ backgroundColor: "var(--accent)" }} />
          <span
            className="h-2 w-6 rounded-full"
            style={{
              backgroundColor: step === 2 ? "var(--accent)" : "var(--border-strong)",
            }}
          />
        </div>
      </div>

      {validationError && (
        <div className="mb-3">
          <ErrorBanner message={validationError} />
        </div>
      )}

      {step === 1 ? (
        <form onSubmit={handleNextStep} className="space-y-3.5">
          <div>
            <label
              htmlFor="signup-org"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Organization / team name
            </label>
            <div className="relative">
              <Building2 className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="signup-org"
                type="text"
                placeholder="Acme Engineering"
                value={orgName}
                onChange={(e) => setOrgName(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-3 pl-9 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="signup-email"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Work email
            </label>
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="signup-email"
                type="email"
                placeholder="lead@example.com"
                value={workEmail}
                onChange={(e) => setWorkEmail(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-3 pl-9 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="signup-password"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Password
            </label>
            <input
              id="signup-password"
              type="password"
              placeholder="Min. 8 characters"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
            />
            <div className="mt-2 flex items-center gap-1.5">
              {[1, 2, 3, 4].map((bar) => (
                <span
                  key={bar}
                  className="h-1 flex-1 rounded-full transition-colors"
                  style={{
                    backgroundColor:
                      passwordScore >= bar
                        ? passwordScore >= 3
                          ? "var(--status-success)"
                          : "var(--status-warning)"
                        : "var(--border-default)",
                  }}
                />
              ))}
              <span className="ml-1 text-[11px] text-[var(--text-muted)]">
                {passwordScore <= 1
                  ? "Weak"
                  : passwordScore === 2
                    ? "Fair"
                    : passwordScore === 3
                      ? "Strong"
                      : "Very strong"}
              </span>
            </div>
          </div>

          <button
            type="submit"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
          >
            <span>Choose agent fleet</span>
            <ArrowRight className="h-4 w-4" />
          </button>
        </form>
      ) : (
        <form onSubmit={handleCompleteSignup} className="space-y-4">
          <div>
            <label
              htmlFor="signup-repo"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Primary GitHub repository
            </label>
            <div className="relative">
              <GitBranch className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="signup-repo"
                type="text"
                value={repoSlug}
                onChange={(e) => setRepoSlug(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-3 pl-9 font-mono text-[13px] text-[var(--text-primary)]"
              />
            </div>
          </div>

          <div>
            <div className="mb-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
              Select initial AI agents ({selectedAgents.length} selected)
            </div>
            <div className="grid grid-cols-2 gap-2">
              {AGENT_BRAND_LIST.slice(0, 8).map((brand) => {
                const active = selectedAgents.includes(brand.id);
                return (
                  <button
                    key={brand.id}
                    type="button"
                    onClick={() => toggleAgent(brand.id)}
                    className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left text-[12px] transition-colors ${
                      active
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <AgentBrandLogo brand={brand} size={16} showBadgeBackground={false} />
                      {brand.shortName}
                    </span>
                    {active && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 text-[12px] text-[var(--text-muted)]">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(e) => setAcceptedTerms(e.target.checked)}
              className="mt-0.5 rounded"
            />
            <span>
              I agree to enforce human-gated approvals (no self-approval) and memory-only bearer
              policies for this organization.
            </span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setStep(1)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3.5 py-2.5 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back
            </button>
            <button
              type="submit"
              style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              className="flex-1 rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
            >
              Provision workspace
            </button>
          </div>
        </form>
      )}

      <div className="mt-5 border-t border-[var(--border-subtle)] pt-4 text-center text-[12.5px] text-[var(--text-muted)]">
        Already have a workspace?{" "}
        <Link
          to="/login"
          className="font-semibold text-[var(--accent)] no-underline hover:underline"
        >
          Sign in
        </Link>
      </div>
    </div>
  );
}

function ForgotPasswordCard({ onBackToLogin }: { onBackToLogin: () => void }) {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!email.trim() || !email.includes("@")) {
      setErr("Enter the work email registered with your organization.");
      return;
    }
    setErr(null);
    setSent(true);
  }

  return (
    <div data-testid="auth-forgot-card">
      <button
        type="button"
        onClick={onBackToLogin}
        className="mb-4 inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)]"
      >
        <ArrowLeft className="h-3.5 w-3.5" />
        Back to sign in
      </button>

      <h1 className="m-0 text-[20px] font-bold tracking-tight text-[var(--text-primary)]">
        Recover access &amp; reset password
      </h1>
      <p className="mt-1 mb-5 text-[13px] leading-relaxed text-[var(--text-muted)]">
        Enter your work email to receive recovery instructions or refresh your Cloudflare Access
        identity token.
      </p>

      {sent ? (
        <div
          data-testid="auth-forgot-sent"
          className="space-y-4 rounded-xl border border-[var(--status-success-border)] bg-[var(--status-success-bg)] p-4"
        >
          <div className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[var(--status-success)]" />
            <div className="text-[12.5px] leading-relaxed text-[var(--text-primary)]">
              Recovery workflow recorded for <strong className="font-mono">{email}</strong>. Note:
              organizations authenticated through Cloudflare Access SSO reset credentials directly
              with their corporate IdP (Okta, Google Workspace, GitHub). Self-serve password reset
              email API is tracked in <code className="font-mono text-[11px]">api-requests.md</code>
              .
            </div>
          </div>
          <button
            type="button"
            onClick={onBackToLogin}
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="w-full rounded-lg px-4 py-2 text-[13px] font-semibold hover:opacity-90"
          >
            Return to Sign In
          </button>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-3.5">
          {err && <ErrorBanner message={err} />}
          <div>
            <label
              htmlFor="forgot-email"
              className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]"
            >
              Work email
            </label>
            <div className="relative">
              <Mail className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--text-subtle)]" />
              <input
                id="forgot-email"
                type="email"
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] py-2 pr-3 pl-9 text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-subtle)]"
              />
            </div>
          </div>

          <button
            type="submit"
            style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
            className="w-full rounded-lg px-4 py-2.5 text-[13.5px] font-semibold hover:opacity-90"
          >
            Send recovery link
          </button>
        </form>
      )}
    </div>
  );
}
