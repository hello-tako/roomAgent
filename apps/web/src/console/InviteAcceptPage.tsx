import { AlertTriangle, CheckCircle2, Clock, Loader2, MailCheck, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  acceptInvite,
  ApiError,
  errorText,
  hydrateSessionFromCookie,
  previewInvite,
  switchWorkspaceSession,
  type InvitePreviewResponse,
} from "../api/kumiro";
import { getStoredSession, type StoredSession } from "../api/session";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_BASE, CONSOLE_URL, isSignupEnabled } from "../shared/constants";
import { Badge } from "../shared/ui";

function displayRole(role: string): string {
  return role === "viewer" ? "guest" : role;
}

function formatExpiry(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function InviteAcceptPage() {
  const { token = "" } = useParams<{ token: string }>();
  const navigate = useNavigate();

  const [preview, setPreview] = useState<InvitePreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewRetryable, setPreviewRetryable] = useState(false);
  const [previewRetry, setPreviewRetry] = useState(0);

  const [session, setSession] = useState<StoredSession | null>(() => getStoredSession());
  const [authChecked, setAuthChecked] = useState<boolean>(() => getStoredSession() !== null);

  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const signupOpen = isSignupEnabled();

  useEffect(() => {
    document.title = "Workspace invitation · Kumiro";
    let active = true;
    const trimmed = token.trim();

    if (!trimmed) {
      setPreview(null);
      setPreviewError("This invitation link is missing a token.");
      setPreviewRetryable(false);
      setPreviewLoading(false);
      return;
    }

    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewRetryable(false);
    void previewInvite(trimmed)
      .then((data) => {
        if (!active) return;
        setPreview(data);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setPreview(null);
        if (err instanceof ApiError) {
          setPreviewRetryable(err.status >= 500);
          setPreviewError(err.message);
        } else {
          setPreviewRetryable(true);
          setPreviewError("Could not load invitation. Check your connection and try again.");
        }
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token, previewRetry]);

  useEffect(() => {
    let active = true;
    const stored = getStoredSession();
    if (stored) {
      setSession(stored);
      setAuthChecked(true);
      return;
    }
    setAuthChecked(false);
    void hydrateSessionFromCookie()
      .then((hydrated) => {
        if (!active) return;
        setSession(hydrated);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
      })
      .finally(() => {
        if (active) setAuthChecked(true);
      });

    return () => {
      active = false;
    };
  }, [token]);

  const trimmedToken = token.trim();
  const nextPath = `${CONSOLE_BASE}/invite/${encodeURIComponent(trimmedToken)}`;
  const nextQuery = encodeURIComponent(nextPath);
  const loginHref = `${CONSOLE_URL}/login?next=${nextQuery}`;
  const signupHref = `${CONSOLE_URL}/signup?next=${nextQuery}`;

  const handleAccept = async () => {
    if (!trimmedToken || accepting) return;
    setAccepting(true);
    setAcceptError(null);
    try {
      const accepted = await acceptInvite(trimmedToken);
      if (accepted.org_id) {
        try {
          const hydrated = await hydrateSessionFromCookie();
          if (hydrated?.orgId !== accepted.org_id) {
            const current = getStoredSession();
            if (current && current.orgId && current.orgId !== accepted.org_id) {
              await switchWorkspaceSession(accepted.org_id);
            }
            await hydrateSessionFromCookie();
          }
        } catch {
          await hydrateSessionFromCookie().catch(() => null);
        }
      }
      void navigate(`${CONSOLE_BASE}/overview`, { replace: true });
    } catch (err) {
      setAcceptError(errorText(err, "Could not accept this invitation."));
    } finally {
      setAccepting(false);
    }
  };

  return (
    <main
      data-testid="invite-accept-page"
      className="k-mesh-bg flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6"
    >
      <div className="w-full max-w-md rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-card)] sm:p-7">
        <div className="flex items-center justify-center">
          <KumiroWordmark size={26} />
        </div>

        {previewLoading ? (
          <div className="mt-6 flex flex-col items-center py-6 text-center">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--k-accent)]" aria-hidden="true" />
            <p className="mt-3 text-[13.5px] text-[var(--k-text-muted)]">Checking invitation…</p>
          </div>
        ) : previewError || !preview ? (
          <div data-testid="invite-invalid" className="mt-6 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] text-[var(--k-danger)]">
              <AlertTriangle className="h-6 w-6" aria-hidden="true" />
            </div>
            <h1 className="mt-4 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              Invitation unavailable
            </h1>
            <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
              {previewError ?? "This invitation link is invalid or has expired."}
            </p>
            <div className="mt-6 flex flex-col gap-2.5">
              {previewRetryable && trimmedToken && (
                <button
                  type="button"
                  data-testid="invite-retry-button"
                  onClick={() => setPreviewRetry((n) => n + 1)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)] hover:bg-[var(--k-accent-soft)]"
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  Retry
                </button>
              )}
              <Link
                to={session ? `${CONSOLE_BASE}/overview` : `${CONSOLE_URL}/login`}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
              >
                {session ? "Go to console" : "Go to sign in"}
              </Link>
            </div>
          </div>
        ) : preview.status !== "pending" ? (
          <div data-testid={`invite-status-${preview.status}`} className="mt-6 text-center">
            <div
              className={`mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border ${
                preview.status === "accepted"
                  ? "border-[var(--k-success-border)] bg-[var(--k-success-soft)] text-[var(--k-success)]"
                  : "border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] text-[var(--k-warning)]"
              }`}
            >
              {preview.status === "accepted" ? (
                <CheckCircle2 className="h-6 w-6" aria-hidden="true" />
              ) : (
                <Clock className="h-6 w-6" aria-hidden="true" />
              )}
            </div>
            <h1 className="mt-4 text-[19px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
              {preview.status === "accepted"
                ? "Invitation already accepted"
                : preview.status === "revoked"
                  ? "Invitation cancelled"
                  : "Invitation expired"}
            </h1>
            <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--k-text-muted)]">
              {preview.status === "accepted"
                ? `This invitation to join ${preview.org_name} has already been used.`
                : `This invitation to join ${preview.org_name} is no longer valid. Ask a workspace admin for a new link.`}
            </p>
            <div className="mt-6">
              <Link
                to={session ? `${CONSOLE_BASE}/overview` : `${CONSOLE_URL}/login`}
                className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)]"
              >
                {session ? "Open console" : "Sign in"}
              </Link>
            </div>
          </div>
        ) : (
          <div data-testid="invite-pending" className="mt-6">
            <div className="text-center">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]">
                <MailCheck className="h-6 w-6" aria-hidden="true" />
              </div>
              <p className="mt-4 font-mono text-[11px] font-semibold tracking-[0.06em] text-[var(--k-accent)] uppercase">
                Workspace invitation
              </p>
              <h1 className="mt-1.5 text-[21px] font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                Join {preview.org_name}
              </h1>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <span className="text-[13px] text-[var(--k-text-secondary)]">Role:</span>
                <Badge tone="accent">{displayRole(preview.role)}</Badge>
              </div>
              <p className="mt-2 text-[12.5px] text-[var(--k-text-muted)]">
                Expires {formatExpiry(preview.expires_at)}
              </p>
            </div>

            {acceptError && (
              <div
                role="alert"
                data-testid="invite-accept-error"
                className="mt-5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[13px] text-[var(--k-danger)]"
              >
                {acceptError}
              </div>
            )}

            {!authChecked ? (
              <div className="mt-6 flex items-center justify-center py-2 text-[13px] text-[var(--k-text-muted)]">
                <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                Checking session…
              </div>
            ) : session ? (
              <div className="mt-6 space-y-3">
                <p className="text-center text-[12.5px] text-[var(--k-text-secondary)]">
                  Signed in as{" "}
                  <span className="font-medium text-[var(--k-text)]">
                    {session.user.email || session.user.display_name || "your account"}
                  </span>
                </p>
                <button
                  type="button"
                  data-testid="invite-accept-button"
                  disabled={accepting}
                  onClick={() => void handleAccept()}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  {accepting ? "Accepting…" : "Accept invite"}
                </button>
                <Link
                  to={loginHref}
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:border-[var(--k-accent-border)] hover:text-[var(--k-text)]"
                >
                  Switch account
                </Link>
              </div>
            ) : (
              <div className="mt-6 space-y-2.5">
                <Link
                  to={loginHref}
                  data-testid="invite-signin-link"
                  className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)] transition-colors hover:bg-[var(--k-accent-hover)]"
                >
                  Sign in to accept
                </Link>
                {signupOpen && (
                  <Link
                    to={signupHref}
                    data-testid="invite-signup-link"
                    className="inline-flex min-h-[44px] w-full items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-2 text-[13.5px] font-semibold text-[var(--k-text)] transition-colors hover:border-[var(--k-accent-border)] hover:bg-[var(--k-hover)]"
                  >
                    Create account to accept
                  </Link>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

export default InviteAcceptPage;
