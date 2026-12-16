import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Loader2,
  Mail,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import {
  ApiError,
  createOAuthSession,
  errorText,
  isOAuthProvider,
  listOAuthWorkspaces,
  safeNext,
  safePlan,
  startEmailOtp,
  startOAuth,
  verifyEmailOtp,
  type OAuthProvider,
} from "../api/kumiro";
import { getStoredSession, rememberOAuthProvider } from "../api/session";
import { AgentLogo } from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL, EMAIL_AUTH_ENABLED, SITE_URL } from "../shared/constants";
import { LanguageSwitcher, useI18n } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  DeterministicLeaseIcon,
  MerkleAuditIcon,
  ZeroTrustHitlIcon,
} from "../shared/kumiro-icons";
import { Badge, useToast } from "../shared/ui";
import { ThemeToggle } from "../shared/theme";

const SECURITY_PILLARS = [
  { icon: ZeroTrustHitlIcon, label: "Zero-Trust PKCE" },
  { icon: DeterministicLeaseIcon, label: "Deterministic Leases" },
  { icon: MerkleAuditIcon, label: "14-day Trial" },
] as const;

export function AuthPage({ mode }: { mode: "signup" | "login" }) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const plan = safePlan(params.get("plan")) ?? "";
  const next = safeNext(params.get("next")) ?? "";
  const reason = params.get("reason") ?? "";
  const oauthError = params.get("error") ?? "";

  const [email, setEmail] = useState("");
  const [agreeTerms, setAgreeTerms] = useState(true);
  const [step, setStep] = useState<"email" | "otp">("email");
  const [otpDigits, setOtpDigits] = useState<string[]>(["", "", "", "", "", ""]);
  const [resendSec, setResendSec] = useState(60);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);

  useEffect(() => {
    document.title = `${mode === "signup" ? "Sign up" : "Sign in"} · Kumiro`;
  }, [mode]);

  useEffect(() => {
    if (step !== "otp" || resendSec <= 0) return;
    const timer = window.setInterval(() => {
      setResendSec((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [step, resendSec]);

  const handleSendOtp = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (mode === "signup" && !agreeTerms) {
      setErrorMsg("Please agree to the Terms of Service and Privacy Policy.");
      return;
    }
    setLoading(true);
    try {
      await startEmailOtp(email);
      setStep("otp");
      setResendSec(60);
      setOtpDigits(["", "", "", "", "", ""]);
      pushToast({
        tone: "info",
        title: "Verification code sent",
        description: "Enter the 6-digit verification code from your inbox.",
      });
      window.setTimeout(() => otpRefs.current[0]?.focus(), 60);
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Could not send verification code.");
    } finally {
      setLoading(false);
    }
  };

  const handleDigitChange = (idx: number, raw: string) => {
    const digit = raw.replace(/\D/g, "").slice(-1);
    const nextDigits = [...otpDigits];
    nextDigits[idx] = digit;
    setOtpDigits(nextDigits);
    setErrorMsg(null);
    if (digit && idx < 5) {
      otpRefs.current[idx + 1]?.focus();
    }
  };

  const handleDigitKeyDown = (idx: number, key: string) => {
    if (key === "Backspace" && !otpDigits[idx] && idx > 0) {
      otpRefs.current[idx - 1]?.focus();
    }
  };

  const handleOtpPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
    if (!pasted) return;
    e.preventDefault();
    const nextDigits = Array.from({ length: 6 }, (_, i) => pasted[i] ?? "");
    setOtpDigits(nextDigits);
    const focusIdx = Math.min(5, pasted.length);
    otpRefs.current[focusIdx]?.focus();
  };

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    const code = otpDigits.join("");
    if (code.length < 6) {
      setErrorMsg("Enter all 6 digits.");
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    try {
      await verifyEmailOtp(email, code);
      pushToast({ tone: "success", title: "Signed in to Kumiro" });
      if (mode === "signup") {
        const qs = plan ? `?plan=${encodeURIComponent(plan)}` : "";
        void navigate(`${CONSOLE_URL}/onboarding${qs}`, { replace: true });
      } else if (next) {
        void navigate(next, { replace: true });
      } else if (plan) {
        void navigate(`${CONSOLE_URL}/checkout?plan=${encodeURIComponent(plan)}`, {
          replace: true,
        });
      } else {
        void navigate(CONSOLE_URL, { replace: true });
      }
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Verification failed.");
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    setErrorMsg(null);
    try {
      await startEmailOtp(email);
      setResendSec(60);
      pushToast({
        tone: "info",
        title: "Fresh 6-digit code sent",
      });
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Could not resend code.");
    }
  };

  const queryCarry = new URLSearchParams();
  if (plan) queryCarry.set("plan", plan);
  if (next) queryCarry.set("next", next);
  const carrySuffix = queryCarry.toString() ? `?${queryCarry.toString()}` : "";

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col justify-between overflow-x-clip bg-[var(--k-bg)] px-4 py-6 sm:px-6">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />

      <header className="relative z-10 mx-auto flex w-full max-w-[1120px] items-center justify-between">
        <a
          href={SITE_URL || "/"}
          className="inline-flex items-center rounded-xl py-1 focus-visible:outline-none"
          aria-label="Kumiro home"
        >
          <KumiroWordmark size={28} />
        </a>
        <div className="flex items-center gap-2">
          <span className="hidden items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-surface-glass)] px-3 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)] backdrop-blur-sm sm:inline-flex">
            <ConvergenceRoomIcon size={13} className="text-[var(--k-accent)]" />
            Control Room
          </span>
          <LanguageSwitcher compact />
          <ThemeToggle compact />
        </div>
      </header>

      <main className="relative z-10 mx-auto my-8 w-full max-w-[460px]">
        {reason === "expired" && (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2.5 rounded-2xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-4 py-3.5 text-[13px] text-[var(--k-warning)] shadow-[var(--k-shadow-xs)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t.auth.sessionExpiredBanner}</span>
          </div>
        )}

        {oauthError && (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2.5 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-3.5 text-[13px] text-[var(--k-danger)] shadow-[var(--k-shadow-xs)]"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{oauthErrorText(oauthError, t.auth.oauthCancelledBanner)}</span>
          </div>
        )}

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-8">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)]">
                <ZeroTrustHitlIcon size={13} className="text-[var(--k-accent)]" />
                {mode === "signup" ? "Workspace Provisioning" : "Zero-Trust Sign-In"}
              </span>
              {plan && <Badge tone="accent">Selected plan: {plan.replace("_", " ")}</Badge>}
            </div>

            {step === "email" ? (
              <>
                <h1 className="text-[25px] leading-[1.16] font-semibold tracking-[-0.035em] text-[var(--k-text)]">
                  {mode === "signup" ? t.auth.signupTitle : t.auth.loginTitle}
                </h1>
                <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  {mode === "signup" ? t.auth.signupSubtitle : t.auth.loginSubtitle}
                </p>

                <div className="mt-6 grid gap-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      startOAuth("google", next || undefined, { plan: plan || undefined })
                    }
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)]"
                  >
                    <span className="inline-flex items-center gap-3">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)]">
                        <AgentLogo id="google" size={15} />
                      </span>
                      <span>{t.auth.continueGoogle}</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-[var(--k-text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--k-accent)]" />
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      startOAuth("github", next || undefined, { plan: plan || undefined })
                    }
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)]"
                  >
                    <span className="inline-flex items-center gap-3">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)]">
                        <AgentLogo id="github" size={15} />
                      </span>
                      <span>{t.auth.continueGithub}</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-[var(--k-text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--k-accent)]" />
                  </button>
                </div>

                {mode === "signup" && (
                  <p className="mt-4 text-center text-[12px] leading-relaxed text-[var(--k-text-muted)]">
                    {t.auth.oauthTermsPrefix}{" "}
                    <a
                      href={`${SITE_URL}/terms`}
                      className="font-medium text-[var(--k-accent)] hover:underline"
                    >
                      {t.auth.termsLink}
                    </a>{" "}
                    &amp;{" "}
                    <a
                      href={`${SITE_URL}/privacy`}
                      className="font-medium text-[var(--k-accent)] hover:underline"
                    >
                      {t.auth.privacyLink}
                    </a>
                    .
                  </p>
                )}

                {EMAIL_AUTH_ENABLED && (
                  <>
                    <div className="my-5 flex items-center gap-3">
                      <span className="h-px flex-1 bg-[var(--k-border)]" />
                      <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                        {t.auth.orDivider}
                      </span>
                      <span className="h-px flex-1 bg-[var(--k-border)]" />
                    </div>

                    <form onSubmit={(e) => void handleSendOtp(e)} className="space-y-4">
                      <div>
                        <label
                          htmlFor="auth-email"
                          className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
                        >
                          {t.auth.emailLabel}
                        </label>
                        <div className="relative mt-1.5">
                          <Mail className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-text-muted)]" />
                          <input
                            id="auth-email"
                            type="email"
                            required
                            value={email}
                            onChange={(e) => setEmail(e.target.value)}
                            placeholder={t.auth.emailPlaceholder}
                            className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 pr-3.5 pl-10 text-[14px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                          />
                        </div>
                      </div>

                      {mode === "signup" && (
                        <label className="flex items-start gap-2.5 text-[12.5px] text-[var(--k-text-secondary)]">
                          <input
                            type="checkbox"
                            checked={agreeTerms}
                            onChange={(e) => setAgreeTerms(e.target.checked)}
                            className="mt-0.5 h-4 w-4 accent-[var(--k-accent)]"
                          />
                          <span>{t.auth.termsAgree}</span>
                        </label>
                      )}

                      {errorMsg && (
                        <div
                          role="alert"
                          className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
                        >
                          {errorMsg}
                        </div>
                      )}

                      <button
                        type="submit"
                        disabled={loading}
                        className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
                      >
                        {loading ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            {t.auth.sendingCode}
                          </>
                        ) : (
                          <>
                            {t.auth.sendCode}
                            <ArrowRight className="h-4 w-4" />
                          </>
                        )}
                      </button>
                    </form>
                  </>
                )}

                <div className="mt-6 border-t border-[var(--k-border)] pt-5 text-center text-[13px] text-[var(--k-text-muted)]">
                  {mode === "signup" ? (
                    <>
                      {t.auth.haveAccount}{" "}
                      <Link
                        to={`${CONSOLE_URL}/login${carrySuffix}`}
                        className="font-semibold text-[var(--k-accent)] hover:underline"
                      >
                        {t.auth.signInLink}
                      </Link>
                    </>
                  ) : (
                    <>
                      {t.auth.noAccount}{" "}
                      <Link
                        to={`${CONSOLE_URL}/signup${carrySuffix}`}
                        className="font-semibold text-[var(--k-accent)] hover:underline"
                      >
                        {t.auth.signUpLink}
                      </Link>
                    </>
                  )}
                </div>
              </>
            ) : (
              <>
                <h1 className="text-[23px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.auth.otpTitle}
                </h1>
                <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">
                  {t.auth.otpSubtitle}{" "}
                  <span className="font-mono font-medium text-[var(--k-text)]">{email}</span>
                </p>

                <form onSubmit={(e) => void handleVerifyOtp(e)} className="mt-6 space-y-5">
                  <div className="grid grid-cols-6 gap-2">
                    {otpDigits.map((digit, idx) => (
                      <input
                        key={idx}
                        ref={(el) => {
                          otpRefs.current[idx] = el;
                        }}
                        type="text"
                        inputMode="numeric"
                        maxLength={1}
                        aria-label={`Verification digit ${idx + 1}`}
                        value={digit}
                        onChange={(e) => handleDigitChange(idx, e.target.value)}
                        onKeyDown={(e) => handleDigitKeyDown(idx, e.key)}
                        onPaste={handleOtpPaste}
                        className="h-[52px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] text-center font-mono text-[20px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    ))}
                  </div>

                  {errorMsg && (
                    <div
                      role="alert"
                      className="rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
                    >
                      {errorMsg}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={loading}
                    className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
                  >
                    {loading ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        {t.auth.verifying}
                      </>
                    ) : (
                      t.auth.verifyCode
                    )}
                  </button>

                  <div className="flex items-center justify-between text-[12.5px]">
                    <button
                      type="button"
                      onClick={() => {
                        setStep("email");
                        setErrorMsg(null);
                      }}
                      className="min-h-[36px] text-[var(--k-text-muted)] transition-colors hover:text-[var(--k-text)]"
                    >
                      {t.auth.changeEmail}
                    </button>
                    {resendSec > 0 ? (
                      <span className="font-mono text-[var(--k-text-muted)]">
                        {t.auth.resendIn} {resendSec}s
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleResend()}
                        className="inline-flex min-h-[36px] items-center gap-1 font-medium text-[var(--k-accent)] hover:underline"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        {t.auth.resendNow}
                      </button>
                    )}
                  </div>
                </form>
              </>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-5 py-3.5 sm:grid-cols-3">
            {SECURITY_PILLARS.map(({ icon: Icon, label }) => (
              <div
                key={label}
                className="flex items-center justify-center gap-1.5 text-[11.5px] font-medium text-[var(--k-text-secondary)]"
              >
                <Icon size={14} className="text-[var(--k-accent)]" />
                <span className="truncate">{label}</span>
              </div>
            ))}
          </div>
        </div>
      </main>

      <footer className="relative z-10 text-center font-mono text-[11.5px] text-[var(--k-text-muted)]">
        Kumiro Control Room
      </footer>
    </div>
  );
}

/** Human copy for `?error=` / OAuth outcome codes the API returns. */
function oauthErrorText(code: string, cancelled: string): string {
  switch (code) {
    case "access_denied":
    case "OAUTH_DENIED":
      return cancelled;
    case "OAUTH_PROFILE_INVALID":
      return "That account has no verified email address. Verify it with the provider, or use another account.";
    case "link_required":
      return "This email already belongs to a Kumiro account. Sign in with the provider you used first.";
    case "expired":
      return "This sign-in expired or was already used. Start again.";
    default:
      return "The provider did not complete the sign-in. Try again.";
  }
}

/* ---------- /app/auth/callback ---------- */

export function AuthCallbackPage() {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const rawProvider = params.get("provider");
  const provider: OAuthProvider | null = isOAuthProvider(rawProvider) ? rawProvider : null;
  const outcome = params.get("oauth") ?? "";
  const code = params.get("code") ?? "";
  const plan = safePlan(params.get("plan")) ?? "";
  const next = safeNext(params.get("next")) ?? "";

  const [loading, setLoading] = useState(true);
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string; status: string }>>(
    [],
  );
  const [canCreate, setCanCreate] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // A pending sign-in is single use; never consume it twice (StrictMode, re-renders).
  const consumed = useRef(false);

  const destination = () =>
    plan ? `${CONSOLE_URL}/checkout?plan=${encodeURIComponent(plan)}` : next || CONSOLE_URL;

  const handleSelectWorkspace = async (workspaceId: string) => {
    if (!provider || consumed.current) return;
    consumed.current = true;
    setSelectingId(workspaceId);
    try {
      await createOAuthSession(provider, workspaceId);
      pushToast({ tone: "success", title: "Signed in" });
      void navigate(destination(), { replace: true });
    } catch (err) {
      setErrorMsg(
        err instanceof ApiError && err.status === 401
          ? `${oauthErrorText("expired", "")} (${err.code})`
          : errorText(
              err,
              "This sign-in could not be completed. Start again from the sign-in page.",
            ),
      );
      setSelectingId(null);
    }
  };

  useEffect(() => {
    document.title = "Completing sign-in · Kumiro";
    if (!provider || outcome === "error" || outcome === "link_required") {
      setErrorMsg(
        oauthErrorText(
          outcome === "link_required" ? "link_required" : code || "error",
          t.auth.oauthCancelledBanner,
        ),
      );
      setLoading(false);
      return;
    }
    // Onboarding reads the provider from this tab; the URL is the source of truth here.
    rememberOAuthProvider(provider);
    let active = true;
    void listOAuthWorkspaces(provider)
      .then((res) => {
        if (!active) return;
        if (res.link_required) {
          setErrorMsg(oauthErrorText("link_required", ""));
          return;
        }
        setWorkspaces(res.workspaces);
        setCanCreate(res.can_create);
        if (res.workspaces.length === 0 && res.can_create) {
          const qs = plan ? `?plan=${encodeURIComponent(plan)}` : "";
          void navigate(`${CONSOLE_URL}/onboarding${qs}`, { replace: true });
        } else if (res.workspaces.length === 1 && res.workspaces[0]) {
          void handleSelectWorkspace(res.workspaces[0].id);
        }
      })
      .catch((err: unknown) => {
        if (!active) return;
        // A reload of this page after the sign-in was already used: the tab still holds it.
        if (err instanceof ApiError && err.status === 401 && getStoredSession()) {
          void navigate(destination(), { replace: true });
          return;
        }
        setErrorMsg(
          err instanceof ApiError
            ? `${oauthErrorText("expired", "")} (${err.code})`
            : errorText(err, oauthErrorText("expired", "")),
        );
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
    // The query string is the only input; re-running would re-read a consumed sign-in.
  }, [params.toString()]);

  return (
    <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] p-4">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />
      <div className="fixed top-4 right-4 z-20">
        <ThemeToggle compact />
      </div>

      <div className="relative z-10 w-full max-w-md overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]">
        <div
          aria-hidden="true"
          className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
        />

        <div className="p-6 sm:p-7">
          <div className="mb-6 flex items-center justify-between gap-2">
            <KumiroWordmark size={26} />
            {provider && (
              <Badge tone="accent">
                <AgentLogo id={provider} size={12} />
                {provider === "github" ? "GitHub" : "Google"}
              </Badge>
            )}
          </div>

          {loading || (selectingId && !errorMsg) ? (
            <div
              className="flex flex-col items-center py-10 text-center"
              data-testid="oauth-callback-loading"
            >
              <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                <Loader2 className="h-6 w-6 animate-spin" />
              </span>
              <p className="mt-4 text-[14px] font-medium text-[var(--k-text)]">
                {t.auth.callbackLoading}
              </p>
              <p className="mt-1 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                Verifying identity &amp; workspace permissions
              </p>
            </div>
          ) : errorMsg ? (
            <div className="space-y-4" data-testid="oauth-callback-error">
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4 text-[13px] text-[var(--k-danger)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              <Link
                to={`${CONSOLE_URL}/login`}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
              >
                Return to sign in
              </Link>
            </div>
          ) : (
            <div>
              <h1 className="text-[21px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                {t.auth.chooseWorkspace}
              </h1>
              <p className="mt-1 text-[13px] text-[var(--k-text-muted)]">
                Select the workspace to open.
              </p>

              <div className="mt-5 space-y-2.5">
                {workspaces.map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    disabled={selectingId !== null}
                    onClick={() => void handleSelectWorkspace(ws.id)}
                    className="group flex min-h-[60px] w-full items-center justify-between rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3 text-left transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:opacity-60"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                        <Building2 className="h-4 w-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-[14px] font-semibold text-[var(--k-text)]">
                          {ws.name}
                        </div>
                        <div className="font-mono text-[11px] uppercase text-[var(--k-text-muted)]">
                          {ws.status || "active"}
                        </div>
                      </div>
                    </div>
                    {selectingId === ws.id ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--k-accent)]" />
                    ) : (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--k-text-muted)] transition-colors group-hover:text-[var(--k-accent)]" />
                    )}
                  </button>
                ))}
              </div>

              {canCreate && (
                <button
                  type="button"
                  onClick={() => {
                    const qs = plan ? `?plan=${encodeURIComponent(plan)}` : "";
                    void navigate(`${CONSOLE_URL}/onboarding${qs}`);
                  }}
                  className="mt-4 flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--k-border-strong)] bg-[var(--k-surface)] py-3 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] hover:text-[var(--k-accent)]"
                >
                  <Plus className="h-4 w-4" />
                  {t.auth.createNewWorkspace}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
