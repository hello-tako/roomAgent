import {
  AlertTriangle,
  ArrowRight,
  Building2,
  CheckCircle2,
  KeyRound,
  Link2,
  Loader2,
  Mail,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  ApiError,
  createOAuthSession,
  errorText,
  fetchMe,
  hydrateSessionFromCookie,
  isOAuthProvider,
  linkOAuthAccount,
  listOAuthWorkspaces,
  logout,
  previewInvite,
  requestJson,
  safeNext,
  safePlan,
  safeRef,
  safeSeats,
  startOAuth,
  verifyTotpChallenge,
  type InvitePreviewResponse,
  type OAuthProvider,
  type OAuthSessionResponse,
} from "../api/kumiro";
import {
  clearAuthHandoff,
  clearSession,
  getStoredSession,
  LEGAL_PRIVACY_VERSION,
  LEGAL_TERMS_VERSION,
  notifyTotpRequired,
  readAuthHandoff,
  readReferralCode,
  rememberOAuthProvider,
  rememberReferralCode,
  saveAuthHandoff,
  saveSession,
  type SessionUser,
  type StoredSession,
} from "../api/session";
import { AgentLogo } from "../shared/agent-logos";
import { KumiroWordmark } from "../shared/brand";
import {
  CONSOLE_BASE,
  CONSOLE_URL,
  EMAIL_AUTH_ENABLED,
  isSignupEnabled,
  SITE_URL,
  SUPPORT_EMAIL,
} from "../shared/constants";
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
  { icon: ZeroTrustHitlIcon, label: "Encrypted sessions" },
  { icon: DeterministicLeaseIcon, label: "Human approvals" },
  { icon: MerkleAuditIcon, label: "14-day Trial" },
] as const;

function displayInviteRole(role: string): string {
  return role === "viewer" ? "guest" : role;
}

const INVITE_NEXT_RE = /^\/app\/invite\/([^/?#]+)$/;
const MAX_INVITE_TOKEN_LENGTH = 256;

function safeInviteToken(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_INVITE_TOKEN_LENGTH || /[\r\n\0/?#\\]/.test(trimmed)) {
    return "";
  }
  return trimmed;
}

function extractInviteToken(next: string | null | undefined, inviteParam?: string | null): string {
  const fromNext = typeof next === "string" ? INVITE_NEXT_RE.exec(next.trim()) : null;
  if (fromNext?.[1]) {
    try {
      const decoded = safeInviteToken(decodeURIComponent(fromNext[1]));
      if (decoded) return decoded;
    } catch {
      // Ignore malformed percent-encoding and fall through to ?invite=.
    }
  }
  return safeInviteToken(inviteParam);
}

function resolveInviteCarry(
  params: URLSearchParams,
  handoffNext: string | null | undefined,
): { next: string; inviteToken: string } {
  const paramNext = safeNext(params.get("next"));
  const paramInvite = safeInviteToken(params.get("invite"));
  const nextFromInvite = paramInvite
    ? `${CONSOLE_BASE}/invite/${encodeURIComponent(paramInvite)}`
    : null;
  const next =
    (paramNext && (!paramInvite || extractInviteToken(paramNext)) ? paramNext : null) ??
    nextFromInvite ??
    paramNext ??
    safeNext(handoffNext) ??
    "";
  return { next, inviteToken: extractInviteToken(next, paramInvite) };
}

interface EmailOtpRequestResponse {
  challenge_id: string;
  expires_at: string;
  delivery: string;
}

interface EmailOtpVerifyResponse {
  user_id: string;
  email: string;
  workspaces: Array<{ id: string; name: string; status: string; role: string }>;
  session: {
    workspace_id: string;
    session_id: string;
    token: string;
    expires_at: string | null;
    token_type: "Bearer";
  } | null;
  totp_required: boolean;
}

type OAuthAcceptInviteResponse = OAuthSessionResponse & { role?: string };

function requestEmailOtpCode(
  email: string,
  inviteToken?: string,
): Promise<EmailOtpRequestResponse> {
  return requestJson<EmailOtpRequestResponse>("/auth/email-otp/request", {
    method: "POST",
    auth: false,
    credentials: "include",
    body: {
      email: email.trim(),
      ...(inviteToken ? { purpose: "invite_accept" } : {}),
    },
  });
}

function submitEmailOtpVerify(input: {
  challengeId: string;
  email: string;
  code: string;
  inviteToken?: string;
  termsAccepted?: boolean;
  source?: "signup" | "login";
}): Promise<EmailOtpVerifyResponse> {
  return requestJson<EmailOtpVerifyResponse>("/auth/email-otp/verify", {
    method: "POST",
    auth: false,
    credentials: "include",
    body: {
      challenge_id: input.challengeId,
      email: input.email.trim(),
      code: input.code,
      ...(input.inviteToken ? { invite_token: input.inviteToken } : {}),
      ...(input.termsAccepted
        ? {
            terms_accepted: true,
            terms_version: LEGAL_TERMS_VERSION,
            privacy_version: LEGAL_PRIVACY_VERSION,
            source: input.source ?? "signup",
          }
        : {}),
    },
  });
}

async function adoptIssuedSession(
  issued: { token?: string; expires_at: string; totp_required?: boolean },
  orgId: string,
  provider: SessionUser["provider"],
  fallbackName?: string,
  fallbackRole?: string,
): Promise<void> {
  const token = issued.token ?? "";
  const totpRequired = issued.totp_required === true;
  const role = fallbackRole === "owner" ? "owner" : fallbackRole === "admin" ? "admin" : "member";
  saveSession({
    orgId,
    token,
    expiresAt: issued.expires_at,
    totpRequired,
    user: { id: "", email: "", display_name: fallbackName ?? "Member", provider },
    workspaces: [
      {
        id: orgId,
        name: fallbackName ?? "Workspace",
        slug: orgId,
        status: "active",
        role,
      },
    ],
  });
  if (totpRequired || !token) {
    const hydrated = await hydrateSessionFromCookie();
    if (hydrated || totpRequired) return;
  }
  try {
    const me = await fetchMe(orgId);
    const slug =
      me.organization.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || me.organization.id;
    saveSession({
      orgId,
      token,
      expiresAt: issued.expires_at,
      totpRequired: false,
      user: { id: me.user_id, email: "", display_name: me.display_name, provider },
      workspaces: [
        {
          id: me.organization.id,
          name: me.organization.name,
          slug,
          status: me.organization.status,
          role: me.owner ? "owner" : role,
        },
      ],
    });
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && err.code === "TOTP_REQUIRED") {
      notifyTotpRequired();
      return;
    }
    const hydrated = await hydrateSessionFromCookie();
    if (hydrated) return;
    clearSession();
    throw err;
  }
}

function buildCarryParams(carry: {
  plan?: string | null;
  seats?: number | null;
  ref?: string | null;
  next?: string | null;
}): URLSearchParams {
  const qs = new URLSearchParams();
  if (carry.plan) qs.set("plan", carry.plan);
  if (carry.seats !== null && carry.seats !== undefined) qs.set("seats", String(carry.seats));
  if (carry.ref) qs.set("ref", carry.ref);
  if (carry.next) qs.set("next", carry.next);
  return qs;
}

function extractCheckoutCarryFromNext(nextPath: string | null): {
  seats: number | null;
  ref: string | null;
} {
  if (!nextPath) return { seats: null, ref: null };
  try {
    const parsed = new URL(nextPath, "https://console.kumiro.dev");
    if (parsed.pathname !== `${CONSOLE_BASE}/checkout`) return { seats: null, ref: null };
    return {
      seats: safeSeats(parsed.searchParams.get("seats")),
      ref: safeRef(parsed.searchParams.get("ref")),
    };
  } catch {
    return { seats: null, ref: null };
  }
}

export function buildPostAuthDestination(carry: {
  plan?: string | null;
  seats?: number | null;
  ref?: string | null;
  next?: string | null;
}): string {
  const nextPath = safeNext(carry.next);
  const nextCheckout = extractCheckoutCarryFromNext(nextPath);
  const plan = safePlan(carry.plan);
  const seats = safeSeats(carry.seats) ?? nextCheckout.seats;
  const ref = safeRef(carry.ref) ?? nextCheckout.ref ?? readReferralCode();
  if (ref) rememberReferralCode(ref);
  if (nextPath && nextPath.startsWith(`${CONSOLE_BASE}/auth/link`)) {
    return nextPath;
  }
  if (plan) {
    const qs = new URLSearchParams({ plan });
    if (seats !== null) qs.set("seats", String(seats));
    if (ref) qs.set("ref", ref);
    return `${CONSOLE_URL}/checkout?${qs.toString()}`;
  }
  return nextPath ?? CONSOLE_URL;
}

export function AuthPage({ mode }: { mode: "signup" | "login" }) {
  const { t } = useI18n();
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const signupOpen = isSignupEnabled();
  const handoff = readAuthHandoff();
  const plan = safePlan(params.get("plan")) ?? safePlan(handoff?.plan) ?? "";
  const seats = safeSeats(params.get("seats")) ?? safeSeats(handoff?.seats);
  const ref = safeRef(params.get("ref")) ?? safeRef(handoff?.ref) ?? readReferralCode() ?? "";
  const { next, inviteToken } = resolveInviteCarry(params, handoff?.next);
  const reason = params.get("reason") ?? "";
  const oauthError = params.get("error") ?? "";

  const [email, setEmail] = useState("");
  // Must default to unchecked so acceptance of Terms & Privacy is explicit.
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [step, setStep] = useState<"email" | "otp" | "no_workspace">("email");
  const [otpChallengeId, setOtpChallengeId] = useState("");
  const [otpDigits, setOtpDigits] = useState<string[]>(["", "", "", "", "", ""]);
  const [resendSec, setResendSec] = useState(60);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [invitePreview, setInvitePreview] = useState<InvitePreviewResponse | null>(null);
  const [invitePreviewLoading, setInvitePreviewLoading] = useState(false);
  const [confirmInviteAccept, setConfirmInviteAccept] = useState(false);
  const otpRefs = useRef<Array<HTMLInputElement | null>>([]);

  useEffect(() => {
    document.title = `${mode === "signup" ? "Sign up" : "Sign in"} · Kumiro`;
  }, [mode]);

  useEffect(() => {
    if (ref) rememberReferralCode(ref);
  }, [ref]);

  useEffect(() => {
    setConfirmInviteAccept(false);
    if (!inviteToken) {
      setInvitePreview(null);
      setInvitePreviewLoading(false);
      return;
    }
    let active = true;
    setInvitePreviewLoading(true);
    void previewInvite(inviteToken)
      .then((data) => {
        if (active) setInvitePreview(data);
      })
      .catch(() => {
        if (active) setInvitePreview(null);
      })
      .finally(() => {
        if (active) setInvitePreviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [inviteToken]);

  useEffect(() => {
    if (!inviteToken || !next) return;
    const existing = readAuthHandoff();
    if (existing?.next === next) return;
    saveAuthHandoff({
      ...(existing ?? {}),
      ...(plan ? { plan } : {}),
      ...(seats !== null && seats !== undefined ? { seats } : {}),
      ...(ref ? { ref } : {}),
      next,
    });
  }, [inviteToken, next, plan, seats, ref]);

  useEffect(() => {
    if (step !== "otp" || resendSec <= 0) return;
    const timer = window.setInterval(() => {
      setResendSec((s) => Math.max(0, s - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [step, resendSec]);

  const queryCarry = buildCarryParams({ plan, seats, ref, next });
  const carrySuffix = queryCarry.toString() ? `?${queryCarry.toString()}` : "";

  const handleOAuth = (provider: OAuthProvider) => {
    setErrorMsg(null);
    if (mode === "signup" && !agreeTerms) {
      setErrorMsg("Please agree to the Terms of Service and Privacy Policy.");
      return;
    }
    startOAuth(provider, next || undefined, {
      plan: plan || undefined,
      seats,
      ref: ref || undefined,
      source: mode,
      termsAccepted: mode === "signup",
    });
  };

  const handleSendOtp = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (mode === "signup" && !agreeTerms) {
      setErrorMsg("Please agree to the Terms of Service and Privacy Policy.");
      return;
    }
    setLoading(true);
    try {
      const requested = await requestEmailOtpCode(email, inviteToken || undefined);
      setOtpChallengeId(requested.challenge_id);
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
    if (!otpChallengeId) {
      setErrorMsg("Request a verification code first.");
      return;
    }
    setLoading(true);
    setErrorMsg(null);
    const acceptInviteOnVerify = Boolean(
      inviteToken && confirmInviteAccept && (!invitePreview || invitePreview.status === "pending"),
    );
    try {
      const verified = await submitEmailOtpVerify({
        challengeId: otpChallengeId,
        email,
        code,
        inviteToken: acceptInviteOnVerify ? inviteToken : undefined,
        termsAccepted: mode === "signup" && agreeTerms,
        source: mode,
      });
      if (verified.session) {
        const joinedWorkspace = verified.workspaces.find(
          (w) => w.id === verified.session?.workspace_id,
        );
        const expiresAt =
          verified.session.expires_at ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString();
        await adoptIssuedSession(
          {
            token: verified.session.token,
            expires_at: expiresAt,
            totp_required: verified.totp_required,
          },
          verified.session.workspace_id,
          "email",
          joinedWorkspace?.name,
          joinedWorkspace?.role,
        );
        const dest = acceptInviteOnVerify
          ? `${CONSOLE_BASE}/overview`
          : buildPostAuthDestination({ plan, seats, ref, next });
        clearAuthHandoff();
        if (verified.totp_required) {
          void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(dest)}`, {
            replace: true,
          });
          return;
        }
        pushToast({
          tone: "success",
          title: acceptInviteOnVerify ? "Invitation accepted" : "Signed in to Kumiro",
        });
        void navigate(dest, { replace: true });
        return;
      }
      if (verified.workspaces.length === 0) {
        setStep("no_workspace");
        return;
      }
      setErrorMsg(
        "Your email was verified, but no active workspace session could be started. Try signing in again.",
      );
    } catch (err) {
      setErrorMsg(errorText(err, "Verification failed."));
    } finally {
      setLoading(false);
    }
  };

  const handleResend = async () => {
    setErrorMsg(null);
    try {
      const requested = await requestEmailOtpCode(email, inviteToken || undefined);
      setOtpChallengeId(requested.challenge_id);
      setResendSec(60);
      pushToast({
        tone: "info",
        title: "Fresh 6-digit code sent",
      });
    } catch (err) {
      setErrorMsg(err instanceof ApiError ? err.message : "Could not resend code.");
    }
  };

  const signupDisabled = mode === "signup" && !signupOpen;
  const termsBlocking = mode === "signup" && !agreeTerms;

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
                {mode === "signup" ? "Create workspace" : "Secure sign-in"}
              </span>
              {plan && <Badge tone="accent">Selected plan: {plan.replace("_", " ")}</Badge>}
            </div>

            {signupDisabled ? (
              <div data-testid="signup-closed-notice" className="space-y-4">
                <h1 className="text-[24px] leading-[1.16] font-semibold tracking-[-0.035em] text-[var(--k-text)]">
                  Sign-ups are currently closed
                </h1>
                <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  New self-serve workspace creation is paused right now. If you already have a
                  Kumiro account or an invitation, sign in below.
                </p>
                <div className="grid gap-2.5 pt-2">
                  <Link
                    to={`${CONSOLE_URL}/login${carrySuffix}`}
                    className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                  >
                    {t.auth.signInLink}
                    <ArrowRight className="h-4 w-4" />
                  </Link>
                  <a
                    href={SITE_URL || "/"}
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                  >
                    Return to home
                  </a>
                </div>
              </div>
            ) : step === "email" ? (
              <>
                <h1 className="text-[25px] leading-[1.16] font-semibold tracking-[-0.035em] text-[var(--k-text)]">
                  {mode === "signup" ? t.auth.signupTitle : t.auth.loginTitle}
                </h1>
                <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  {mode === "signup" ? t.auth.signupSubtitle : t.auth.loginSubtitle}
                </p>

                {inviteToken && (invitePreview || !invitePreviewLoading) && (
                  <div
                    data-testid="auth-invite-banner"
                    className="mt-4 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--k-text)]"
                  >
                    {invitePreview?.status === "pending" ? (
                      <>
                        You were invited to join{" "}
                        <strong className="font-semibold">{invitePreview.org_name}</strong> as{" "}
                        <strong className="font-semibold">
                          {displayInviteRole(invitePreview.role)}
                        </strong>
                        . You will be asked to confirm before joining.
                      </>
                    ) : invitePreview ? (
                      <>
                        This invitation to join{" "}
                        <strong className="font-semibold">{invitePreview.org_name}</strong> is{" "}
                        {invitePreview.status}.
                      </>
                    ) : (
                      "Sign in to review and confirm your workspace invitation."
                    )}
                  </div>
                )}

                {mode === "signup" && (
                  <label className="mt-5 flex items-start gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    <input
                      type="checkbox"
                      name="terms_accepted"
                      checked={agreeTerms}
                      onChange={(e) => {
                        setAgreeTerms(e.target.checked);
                        if (e.target.checked) setErrorMsg(null);
                      }}
                      className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--k-accent)]"
                    />
                    <span>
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
                    </span>
                  </label>
                )}

                <div className="mt-5 grid gap-2.5">
                  <button
                    type="button"
                    disabled={termsBlocking}
                    onClick={() => handleOAuth("google")}
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:cursor-not-allowed disabled:opacity-55"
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
                    disabled={termsBlocking}
                    onClick={() => handleOAuth("github")}
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:cursor-not-allowed disabled:opacity-55"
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

                {errorMsg && !EMAIL_AUTH_ENABLED && (
                  <div
                    role="alert"
                    className="mt-4 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
                  >
                    {errorMsg}
                  </div>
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
                        disabled={loading || termsBlocking}
                        className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:cursor-not-allowed disabled:opacity-60"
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
                  ) : signupOpen ? (
                    <>
                      {t.auth.noAccount}{" "}
                      <Link
                        to={`${CONSOLE_URL}/signup${carrySuffix}`}
                        className="font-semibold text-[var(--k-accent)] hover:underline"
                      >
                        {t.auth.signUpLink}
                      </Link>
                    </>
                  ) : (
                    <span>New sign-ups are currently invite-only.</span>
                  )}
                </div>
              </>
            ) : step === "no_workspace" ? (
              <div data-testid="email-otp-no-workspace" className="space-y-4">
                <h1 className="text-[23px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  Email verified
                </h1>
                <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  Your email{" "}
                  <span className="font-mono font-medium text-[var(--k-text)]">{email.trim()}</span>{" "}
                  was verified, but no workspace is attached to it yet. Continue with Google or
                  GitHub to create a workspace, or return to sign in.
                </p>
                <div className="grid gap-2.5 pt-1">
                  <button
                    type="button"
                    disabled={termsBlocking}
                    onClick={() => handleOAuth("google")}
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:cursor-not-allowed disabled:opacity-55"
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
                    disabled={termsBlocking}
                    onClick={() => handleOAuth("github")}
                    className="group flex min-h-[46px] w-full items-center justify-between rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-all hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <span className="inline-flex items-center gap-3">
                      <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text)]">
                        <AgentLogo id="github" size={15} />
                      </span>
                      <span>{t.auth.continueGithub}</span>
                    </span>
                    <ArrowRight className="h-4 w-4 text-[var(--k-text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--k-accent)]" />
                  </button>
                  {inviteToken && (
                    <Link
                      to={`${CONSOLE_BASE}/invite/${encodeURIComponent(inviteToken)}`}
                      className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] py-2.5 text-[13px] font-semibold text-[var(--k-accent)] transition-colors hover:bg-[var(--k-hover)]"
                    >
                      Review invitation
                    </Link>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setStep("email");
                      setErrorMsg(null);
                      setOtpDigits(["", "", "", "", "", ""]);
                      if (mode !== "login") {
                        void navigate(`${CONSOLE_URL}/login${carrySuffix}`, { replace: true });
                      }
                    }}
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                  >
                    Return to sign in
                  </button>
                </div>
              </div>
            ) : (
              <>
                <h1 className="text-[23px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
                  {t.auth.otpTitle}
                </h1>
                <p className="mt-1.5 text-[13.5px] text-[var(--k-text-muted)]">
                  {t.auth.otpSubtitle}{" "}
                  <span className="font-mono font-medium text-[var(--k-text)]">{email}</span>
                </p>

                {inviteToken && (invitePreview || !invitePreviewLoading) && (
                  <div
                    data-testid="auth-invite-banner"
                    className="mt-4 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--k-text)]"
                  >
                    {invitePreview?.status === "pending" ? (
                      <>
                        You were invited to join{" "}
                        <strong className="font-semibold">{invitePreview.org_name}</strong> as{" "}
                        <strong className="font-semibold">
                          {displayInviteRole(invitePreview.role)}
                        </strong>
                        .
                      </>
                    ) : invitePreview ? (
                      <>
                        This invitation to join{" "}
                        <strong className="font-semibold">{invitePreview.org_name}</strong> is{" "}
                        {invitePreview.status}.
                      </>
                    ) : (
                      "You have a pending workspace invitation."
                    )}
                  </div>
                )}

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

                  {inviteToken && (!invitePreview || invitePreview.status === "pending") && (
                    <label className="flex items-start gap-2.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                      <input
                        type="checkbox"
                        name="accept_invite_confirm"
                        data-testid="auth-invite-confirm-checkbox"
                        checked={confirmInviteAccept}
                        onChange={(e) => setConfirmInviteAccept(e.target.checked)}
                        className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--k-accent)]"
                      />
                      <span>
                        Accept invitation to join{" "}
                        <strong className="font-semibold text-[var(--k-text)]">
                          {invitePreview?.org_name ?? "this workspace"}
                        </strong>{" "}
                        after verifying
                      </span>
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
    case "ACCOUNT_LINK_REQUIRED":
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
  const handoff = readAuthHandoff();
  const plan = safePlan(params.get("plan")) ?? safePlan(handoff?.plan) ?? "";
  const seats = safeSeats(params.get("seats")) ?? safeSeats(handoff?.seats);
  const ref = safeRef(params.get("ref")) ?? safeRef(handoff?.ref) ?? readReferralCode() ?? "";
  const { next, inviteToken } = resolveInviteCarry(params, handoff?.next);

  const [loading, setLoading] = useState(true);
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string; status: string }>>(
    [],
  );
  const [canCreate, setCanCreate] = useState(false);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [acceptingInvite, setAcceptingInvite] = useState(false);
  const [invitePreview, setInvitePreview] = useState<InvitePreviewResponse | null>(null);
  const [invitePreviewLoading, setInvitePreviewLoading] = useState(false);
  const [invitePreviewError, setInvitePreviewError] = useState<string | null>(null);
  const [inviteDeclined, setInviteDeclined] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [retryWorkspaceId, setRetryWorkspaceId] = useState<string | null>(null);
  const [retryInvite, setRetryInvite] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  // A pending sign-in is single use; never consume it twice (StrictMode, re-renders),
  // but reset on network/5xx errors so the user can retry without reloading.
  const consumed = useRef(false);

  const carryParams = buildCarryParams({ plan, seats, ref, next });
  const carrySuffix = carryParams.toString() ? `?${carryParams.toString()}` : "";
  const noNextCarry = buildCarryParams({ plan, seats, ref });
  const noNextSuffix = noNextCarry.toString() ? `?${noNextCarry.toString()}` : "";
  const destination = (skipNext = false) =>
    buildPostAuthDestination({ plan, seats, ref, next: skipNext ? null : next });

  const linkRoute = (p: OAuthProvider) => {
    const qs = buildCarryParams({ plan, seats, ref, next });
    qs.set("provider", p);
    return `${CONSOLE_URL}/auth/link?${qs.toString()}`;
  };

  const handleSelectWorkspace = async (workspaceId: string, skipNext = false) => {
    if (!provider || consumed.current) return;
    consumed.current = true;
    setErrorMsg(null);
    setRetryWorkspaceId(null);
    setSelectingId(workspaceId);
    try {
      const issued = await createOAuthSession(provider, workspaceId);
      const dest = destination(skipNext || inviteDeclined);
      clearAuthHandoff();
      if (issued.totp_required) {
        void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(dest)}`, {
          replace: true,
        });
        return;
      }
      pushToast({ tone: "success", title: "Signed in" });
      void navigate(dest, { replace: true });
    } catch (err) {
      const retryable = !(err instanceof ApiError) || err.status >= 500;
      if (retryable) {
        consumed.current = false;
        setRetryWorkspaceId(workspaceId);
      }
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

  const handleAcceptInvite = async (activeProvider: OAuthProvider, token: string) => {
    if (consumed.current) return;
    consumed.current = true;
    setErrorMsg(null);
    setRetryWorkspaceId(null);
    setRetryInvite(false);
    setAcceptingInvite(true);
    try {
      const currentHandoff = readAuthHandoff();
      const termsAccepted = currentHandoff?.termsAccepted === true;
      const source = currentHandoff?.source;
      const issued = await requestJson<OAuthAcceptInviteResponse>(
        `/oauth/${activeProvider}/accept-invite`,
        {
          method: "POST",
          auth: false,
          credentials: "include",
          body: {
            invite_token: token,
            ...(source ? { source } : {}),
            ...(termsAccepted
              ? {
                  terms_accepted: true,
                  terms_version: currentHandoff?.termsVersion ?? LEGAL_TERMS_VERSION,
                  privacy_version: currentHandoff?.privacyVersion ?? LEGAL_PRIVACY_VERSION,
                }
              : {}),
          },
        },
      );
      await adoptIssuedSession(
        issued,
        issued.workspace_id,
        activeProvider,
        issued.workspace?.name,
        issued.role,
      );
      const dest = `${CONSOLE_BASE}/overview`;
      clearAuthHandoff();
      if (issued.totp_required) {
        void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(dest)}`, {
          replace: true,
        });
        return;
      }
      pushToast({ tone: "success", title: "Invitation accepted" });
      void navigate(dest, { replace: true });
    } catch (err) {
      const retryable = !(err instanceof ApiError) || err.status >= 500;
      if (retryable) {
        consumed.current = false;
        setRetryInvite(true);
      }
      setErrorMsg(
        err instanceof ApiError && err.status === 401
          ? `${oauthErrorText("expired", "")} (${err.code})`
          : errorText(err, "Could not accept this invitation. Please try again."),
      );
    } finally {
      setAcceptingInvite(false);
    }
  };

  useEffect(() => {
    document.title = "Completing sign-in · Kumiro";
    if (provider && outcome === "link_required") {
      rememberOAuthProvider(provider);
      void navigate(linkRoute(provider), { replace: true });
      return;
    }
    if (!provider || outcome === "error") {
      setErrorMsg(oauthErrorText(code || "error", t.auth.oauthCancelledBanner));
      setLoading(false);
      return;
    }
    // Onboarding reads the provider from this tab; the URL is the source of truth here.
    rememberOAuthProvider(provider);
    if (ref) rememberReferralCode(ref);
    let active = true;
    setLoading(true);
    setErrorMsg(null);
    setRetryWorkspaceId(null);
    setRetryInvite(false);
    setInviteDeclined(false);
    setInvitePreview(null);
    setInvitePreviewError(null);
    setInvitePreviewLoading(false);
    void listOAuthWorkspaces(provider)
      .then(async (res) => {
        if (!active) return;
        if (res.link_required) {
          void navigate(linkRoute(provider), { replace: true });
          return;
        }
        setWorkspaces(res.workspaces);
        setCanCreate(res.can_create);
        if (inviteToken) {
          setInvitePreviewLoading(true);
          try {
            const preview = await previewInvite(inviteToken);
            if (!active) return;
            setInvitePreview(preview);
          } catch (err) {
            if (!active) return;
            setInvitePreview(null);
            setInvitePreviewError(
              err instanceof ApiError
                ? err.message
                : "Could not load invitation details. Check your connection or confirm below.",
            );
          } finally {
            if (active) setInvitePreviewLoading(false);
          }
        } else if (res.workspaces.length === 0 && res.can_create) {
          void navigate(`${CONSOLE_URL}/onboarding${carrySuffix}`, { replace: true });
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
        if (!(err instanceof ApiError) || err.status >= 500) {
          consumed.current = false;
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
    // The query string and explicit retry counter are the only inputs.
  }, [params.toString(), retryNonce]);

  const handleDeclineInvite = () => {
    setInviteDeclined(true);
    if (workspaces.length > 0) {
      clearAuthHandoff();
      if (workspaces.length === 1 && workspaces[0]) {
        void handleSelectWorkspace(workspaces[0].id, true);
      }
      return;
    }
    if (canCreate) {
      void navigate(`${CONSOLE_URL}/onboarding${noNextSuffix}`, { replace: true });
      return;
    }
    clearAuthHandoff();
    void navigate(`${CONSOLE_URL}/login`, { replace: true });
  };

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logout();
      void navigate(`${CONSOLE_URL}/login`, { replace: true });
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] p-4">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />
      <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
        <LanguageSwitcher compact />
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

          {loading || ((selectingId || acceptingInvite) && !errorMsg) ? (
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
                {acceptingInvite
                  ? "Accepting workspace invitation"
                  : "Verifying identity & workspace permissions"}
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
              {provider && !consumed.current && (
                <button
                  type="button"
                  onClick={() => {
                    if (outcome === "error") {
                      const currentHandoff = readAuthHandoff();
                      startOAuth(provider, next || undefined, {
                        plan: plan || undefined,
                        seats,
                        ref: ref || undefined,
                        source: currentHandoff?.source,
                        termsAccepted: currentHandoff?.termsAccepted,
                      });
                    } else if (retryWorkspaceId) {
                      void handleSelectWorkspace(retryWorkspaceId);
                    } else if (retryInvite && inviteToken) {
                      void handleAcceptInvite(provider, inviteToken);
                    } else {
                      setRetryNonce((n) => n + 1);
                    }
                  }}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 text-[13.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)]"
                >
                  <RefreshCw className="h-4 w-4" />
                  Try again
                </button>
              )}
              <Link
                to={`${CONSOLE_URL}/login${carrySuffix}`}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
              >
                Return to sign in
              </Link>
            </div>
          ) : inviteToken && !inviteDeclined ? (
            invitePreviewLoading ? (
              <div className="flex flex-col items-center py-10 text-center">
                <Loader2 className="h-6 w-6 animate-spin text-[var(--k-accent)]" />
                <p className="mt-3 text-[13.5px] text-[var(--k-text-muted)]">
                  Loading invitation details…
                </p>
              </div>
            ) : invitePreview && invitePreview.status !== "pending" ? (
              <div data-testid="oauth-invite-confirm" className="space-y-4">
                <h1 className="text-[21px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                  {invitePreview.status === "accepted"
                    ? "Invitation already accepted"
                    : invitePreview.status === "revoked"
                      ? "Invitation cancelled"
                      : "Invitation expired"}
                </h1>
                <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                  {invitePreview.status === "accepted"
                    ? `This invitation to join ${invitePreview.org_name} has already been used.`
                    : `This invitation to join ${invitePreview.org_name} is no longer valid. Ask a workspace admin for a new link.`}
                </p>
                <button
                  type="button"
                  onClick={handleDeclineInvite}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  {workspaces.length > 0
                    ? "Continue to my workspace"
                    : canCreate
                      ? "Create a workspace"
                      : "Return to sign in"}
                </button>
              </div>
            ) : (
              <div data-testid="oauth-invite-confirm" className="space-y-4">
                <h1 className="text-[21px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                  Accept invitation to join?
                </h1>
                {invitePreview ? (
                  <div className="rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] p-4 text-[13.5px] leading-relaxed text-[var(--k-text)]">
                    <p className="m-0">
                      You were invited to join{" "}
                      <strong className="font-semibold">{invitePreview.org_name}</strong> as{" "}
                      <strong className="font-semibold">
                        {displayInviteRole(invitePreview.role)}
                      </strong>
                      .
                    </p>
                  </div>
                ) : (
                  <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                    {invitePreviewError ??
                      "Confirm that you want to accept this workspace invitation."}
                  </p>
                )}
                <div className="space-y-2.5 pt-1">
                  {provider && (
                    <button
                      type="button"
                      data-testid="oauth-invite-accept-button"
                      disabled={acceptingInvite}
                      onClick={() => void handleAcceptInvite(provider, inviteToken)}
                      className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
                    >
                      {workspaces.length > 0 ? "Accept invitation" : "Accept invitation & continue"}
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="oauth-invite-decline-button"
                    onClick={handleDeclineInvite}
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-text)]"
                  >
                    {workspaces.length > 0
                      ? "Decline / go to my workspace"
                      : canCreate
                        ? "Decline and create workspace"
                        : "Decline / back to sign in"}
                  </button>
                </div>
              </div>
            )
          ) : workspaces.length === 0 && !canCreate ? (
            <div data-testid="oauth-no-workspace" className="space-y-4">
              <h1 className="text-[21px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                No workspace available
              </h1>
              <p className="text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
                Your account does not belong to any workspace yet, and self-serve workspace creation
                is currently disabled. Ask a workspace admin for an invitation or contact support.
              </p>
              <div className="space-y-2.5 pt-1">
                <a
                  href={`mailto:${SUPPORT_EMAIL}`}
                  data-testid="oauth-contact-support"
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] no-underline shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  <Mail className="h-4 w-4" aria-hidden="true" />
                  Contact support
                </a>
                <button
                  type="button"
                  disabled={signingOut}
                  onClick={() => void handleSignOut()}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2.5 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-text)] disabled:opacity-60"
                >
                  Sign out
                </button>
                <Link
                  to={`${CONSOLE_URL}/login`}
                  className="inline-flex min-h-[40px] w-full items-center justify-center text-[13px] font-medium text-[var(--k-accent)] hover:underline"
                >
                  Back to sign in
                </Link>
              </div>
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
                    void navigate(`${CONSOLE_URL}/onboarding${carrySuffix}`);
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

/* ---------- /app/auth/totp ---------- */

export function AuthTotpPage() {
  const { pushToast } = useToast();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const nextDest = safeNext(params.get("next")) ?? `${CONSOLE_URL}/overview`;

  const [useRecovery, setUseRecovery] = useState(false);
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Two-factor verification · Kumiro";
    if (!getStoredSession()) {
      void hydrateSessionFromCookie();
    }
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const trimmed = value.trim();
    if (!useRecovery && !/^\d{6}$/.test(trimmed)) {
      setErrorMsg("Enter the 6-digit code from your authenticator app.");
      return;
    }
    if (useRecovery && trimmed.length < 6) {
      setErrorMsg("Enter a valid recovery code.");
      return;
    }
    setSubmitting(true);
    try {
      await verifyTotpChallenge(useRecovery ? { recovery_code: trimmed } : { code: trimmed });
      pushToast({ tone: "success", title: "Two-factor verification complete" });
      void navigate(nextDest, { replace: true });
    } catch (err) {
      setErrorMsg(errorText(err, "Verification failed. Check your code and try again."));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSignOut = async () => {
    await logout();
    void navigate(`${CONSOLE_URL}/login`, { replace: true });
  };

  return (
    <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] p-4">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />
      <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
        <LanguageSwitcher compact />
        <ThemeToggle compact />
      </div>

      <main className="relative z-10 w-full max-w-md overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]">
        <div
          aria-hidden="true"
          className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
        />
        <div className="p-6 sm:p-8" data-testid="totp-challenge-page">
          <div className="mb-5 flex items-center justify-between gap-2">
            <KumiroWordmark size={26} />
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)]">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--k-accent)]" />
              2FA Required
            </span>
          </div>

          <h1 className="text-[23px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
            Verify your identity
          </h1>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
            {useRecovery
              ? "Enter one of your single-use recovery codes to finish signing in."
              : "Enter the 6-digit verification code from your authenticator app."}
          </p>

          <form onSubmit={(e) => void handleSubmit(e)} className="mt-6 space-y-4">
            <div>
              <label
                htmlFor="totp-code-input"
                className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
              >
                {useRecovery ? "Recovery code" : "6-digit authentication code"}
              </label>
              <input
                id="totp-code-input"
                type="text"
                inputMode={useRecovery ? "text" : "numeric"}
                autoComplete="one-time-code"
                maxLength={useRecovery ? 32 : 6}
                placeholder={useRecovery ? "ABCD-EFGH" : "000000"}
                value={value}
                onChange={(e) => {
                  const raw = e.target.value;
                  setValue(useRecovery ? raw : raw.replace(/\D/g, "").slice(0, 6));
                  setErrorMsg(null);
                }}
                className="mt-1.5 min-h-[48px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2.5 text-center font-mono text-[20px] font-semibold tracking-[0.2em] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
              />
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
              disabled={submitting}
              className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Verifying…
                </>
              ) : (
                <>
                  Verify and continue
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
          </form>

          <div className="mt-5 flex items-center justify-between gap-2 border-t border-[var(--k-border)] pt-4 text-[12.5px]">
            <button
              type="button"
              onClick={() => {
                setUseRecovery((v) => !v);
                setValue("");
                setErrorMsg(null);
              }}
              className="inline-flex min-h-[36px] items-center gap-1.5 font-medium text-[var(--k-accent)] hover:underline"
            >
              <KeyRound className="h-3.5 w-3.5" />
              {useRecovery ? "Use authenticator app" : "Use a recovery code"}
            </button>
            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="min-h-[36px] text-[var(--k-text-muted)] transition-colors hover:text-[var(--k-text)]"
            >
              Sign out
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}

/* ---------- /app/auth/link ---------- */

export function AuthLinkPage() {
  const { pushToast } = useToast();
  const location = useLocation();
  const navigate = useNavigate();
  const [params] = useSearchParams();

  const rawProvider = params.get("provider");
  const provider: OAuthProvider | null = isOAuthProvider(rawProvider) ? rawProvider : null;
  const handoff = readAuthHandoff();
  const plan = safePlan(params.get("plan")) ?? safePlan(handoff?.plan) ?? "";
  const seats = safeSeats(params.get("seats")) ?? safeSeats(handoff?.seats);
  const ref = safeRef(params.get("ref")) ?? safeRef(handoff?.ref) ?? readReferralCode() ?? "";
  const { next } = resolveInviteCarry(params, handoff?.next);
  const carryQuery = buildCarryParams({ plan, seats, ref, next }).toString();
  const carrySuffix = carryQuery ? `?${carryQuery}` : "";
  const returnToLink = `${location.pathname}${location.search}`;
  const signInQuery = buildCarryParams({ plan, seats, ref, next: returnToLink }).toString();
  const signInHref = `${CONSOLE_URL}/login?${signInQuery}`;

  const [session, setSession] = useState<StoredSession | null>(() => getStoredSession());
  const [checking, setChecking] = useState(() => !getStoredSession());
  const [linking, setLinking] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (ref) rememberReferralCode(ref);
  }, [ref]);

  useEffect(() => {
    document.title = "Link account · Kumiro";
    if (getStoredSession()) {
      setChecking(false);
      return;
    }
    let active = true;
    void hydrateSessionFromCookie()
      .then((hydrated) => {
        if (active) setSession(hydrated);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const providerLabel =
    provider === "github" ? "GitHub" : provider === "google" ? "Google" : "this provider";

  const handleConfirmLink = async () => {
    if (!provider || !session) return;
    setLinking(true);
    setErrorMsg(null);
    try {
      const issued = await linkOAuthAccount(provider, session.orgId);
      const dest = buildPostAuthDestination({ plan, seats, ref, next });
      clearAuthHandoff();
      if (issued.totp_required) {
        void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(dest)}`, {
          replace: true,
        });
        return;
      }
      pushToast({ tone: "success", title: `${providerLabel} account linked` });
      void navigate(dest, { replace: true });
    } catch (err) {
      setErrorMsg(errorText(err, "Could not link this account. Sign in again and retry."));
    } finally {
      setLinking(false);
    }
  };

  return (
    <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] p-4">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />
      <div className="fixed top-4 right-4 z-20 flex items-center gap-2">
        <LanguageSwitcher compact />
        <ThemeToggle compact />
      </div>

      <main className="relative z-10 w-full max-w-md overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-float)]">
        <div
          aria-hidden="true"
          className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
        />
        <div className="p-6 sm:p-8" data-testid="account-link-page">
          <div className="mb-5 flex items-center justify-between gap-2">
            <KumiroWordmark size={26} />
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text-secondary)]">
              <Link2 className="h-3.5 w-3.5 text-[var(--k-accent)]" />
              Account Link
            </span>
          </div>

          <h1 className="text-[22px] leading-tight font-semibold tracking-[-0.03em] text-[var(--k-text)]">
            Link {providerLabel} to your existing account
          </h1>
          <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
            An existing Kumiro account already uses this email address. For your security, confirm
            ownership by linking {providerLabel} from an active session.
          </p>

          {errorMsg && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2.5 rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-3.5 text-[13px] text-[var(--k-danger)]"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {checking ? (
            <div className="flex items-center justify-center py-8 text-[var(--k-text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
          ) : session && provider ? (
            <div className="mt-6 space-y-3">
              <button
                type="button"
                disabled={linking}
                onClick={() => void handleConfirmLink()}
                className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-60"
              >
                {linking ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Linking…
                  </>
                ) : (
                  <>
                    Confirm and link {providerLabel}
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>
              <Link
                to={`${CONSOLE_URL}/login${carrySuffix}`}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] py-2.5 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              >
                Cancel
              </Link>
            </div>
          ) : (
            <div className="mt-6 space-y-3">
              <Link
                to={signInHref}
                data-testid="auth-link-signin"
                className="inline-flex min-h-[46px] w-full items-center justify-center gap-2 rounded-xl bg-[var(--k-accent)] py-2.5 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)]"
              >
                Sign in with existing provider
                <ArrowRight className="h-4 w-4" />
              </Link>
              <p className="m-0 text-center text-[12px] leading-relaxed text-[var(--k-text-muted)]">
                You can sign in with your existing session or an email verification code to complete
                linking.
              </p>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
