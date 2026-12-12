import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  OAUTH_CALLBACK_PATH,
  OAUTH_PROVIDERS,
  bootstrapLocalFixture,
  createHumanSession,
  createInvitedWorkspace,
  createOAuthSession,
  createOAuthWorkspace,
  fetchMe,
  isOAuthProvider,
  linkOAuthIdentity,
  listAccessOrganizations,
  listOAuthWorkspaces,
  oauthEnabled,
  oauthStartUrl,
  type OAuthProvider,
  type OAuthSessionResponse,
  type OAuthWorkspaces,
} from "../api";
import { BrandMark, ErrorBanner } from "../components/ui/Primitives";
import { clearHuman, setHuman } from "../session";
export type AuthView = "login" | "signup" | "forgot-password";
type Props = { view: AuthView; sessionExpired: boolean; onSignedIn: () => void };
type Org = { id: string; name: string; status: string };
const btn =
  "rounded-lg bg-[var(--accent)] px-4 py-2.5 font-semibold text-[var(--accent-fg)] hover:opacity-90 disabled:opacity-50";
const field =
  "mt-1 block w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-canvas)] px-3 py-2";
export function AuthPages(props: Props) {
  if (props.view !== "login")
    return (
      <main className="p-8 text-center">
        <h1>Hiện chỉ dùng theo lời mời</h1>
        <Link to="/login">Đăng nhập</Link>
      </main>
    );
  return <InvitedLogin {...props} />;
}

const PROVIDER_LABEL: Record<OAuthProvider, string> = { google: "Google", github: "GitHub" };

/** After sign-in, return to where the user was (e.g. /billing after checkout), never to auth pages. */
function destinationFrom(pathname: string, search: string): string {
  if (pathname === "/login" || pathname === OAUTH_CALLBACK_PATH || pathname.startsWith("/auth/"))
    return "/";
  return pathname + search;
}

async function adoptSession(
  orgId: string,
  issued: { token: string; expires_at: string },
): Promise<void> {
  setHuman({ orgId, token: issued.token, expiresAt: issued.expires_at, displayName: "Operator" });
  try {
    const me = await fetchMe(orgId);
    setHuman({
      orgId,
      token: issued.token,
      expiresAt: issued.expires_at,
      displayName: me.display_name,
    });
  } catch {
    clearHuman();
    throw new Error("Sign-in failed.");
  }
}

function OAuthButtons({ enabled }: { enabled: boolean }) {
  if (!enabled) return null;
  return (
    <div className="space-y-2" data-testid="oauth-buttons">
      {OAUTH_PROVIDERS.map((provider) => (
        <a
          key={provider}
          href={oauthStartUrl(provider)}
          data-testid={`oauth-${provider}`}
          className="flex w-full items-center justify-center rounded-lg border border-[var(--border-default)] bg-[var(--bg-elevated)] px-4 py-2.5 font-semibold hover:bg-[var(--bg-hover)]"
        >
          Continue with {PROVIDER_LABEL[provider]}
        </a>
      ))}
    </div>
  );
}

const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_DENIED: "The sign-in was cancelled at the provider.",
  OAUTH_PROVIDER_ERROR: "The provider did not complete the sign-in. Try again.",
  OAUTH_PROFILE_INVALID: "The provider account has no verified email address.",
};

/** Console side of the OAuth contract: pending sign-in (HttpOnly cookie) → workspace → session. */
export function OAuthCallback({ onSignedIn }: { onSignedIn: () => void }) {
  const location = useLocation(),
    navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const outcome = params.get("oauth");
  const rawProvider = params.get("provider");
  const provider: OAuthProvider | null = isOAuthProvider(rawProvider) ? rawProvider : null;
  const [state, setState] = useState<OAuthWorkspaces | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [name, setName] = useState(""),
    [accessOrgs, setAccessOrgs] = useState<Org[] | null>(null);
  // A pending sign-in is single use; never post it twice (StrictMode, re-renders).
  const consumed = useRef(false);

  async function finish(issued: OAuthSessionResponse, destination: string) {
    await adoptSession(issued.workspace_id, issued);
    onSignedIn();
    void navigate(destination, { replace: true });
  }
  async function run(action: () => Promise<void>) {
    if (busy || consumed.current) return;
    consumed.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError("This sign-in could not be completed. Start again from the sign-in page.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    let current = true;
    if (!provider || outcome === "error") {
      setError(
        OAUTH_ERRORS[params.get("code") ?? ""] ??
          "This sign-in could not be completed. Start again from the sign-in page.",
      );
      return;
    }
    void listOAuthWorkspaces(provider)
      .then((res) => {
        if (!current) return;
        setState(res);
        if (res.link_required) {
          void listAccessOrganizations()
            .then((r) => current && setAccessOrgs(r.organizations))
            .catch(() => current && setAccessOrgs([]));
        } else if (res.workspaces.length === 1 && res.workspaces[0]) {
          const only = res.workspaces[0];
          void run(async () => finish(await createOAuthSession(provider, only.id), "/"));
        }
      })
      .catch(() => {
        if (current)
          setError("This sign-in expired or was already used. Start again from the sign-in page.");
      });
    return () => {
      current = false;
    };
    // The query string is the only input; re-running would re-read a consumed sign-in.
  }, [location.search]);

  const label = provider ? PROVIDER_LABEL[provider] : "provider";
  return (
    <main className="console-grid-bg flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] p-4 text-[var(--text-primary)]">
      <section
        data-testid="oauth-callback-card"
        className="w-full max-w-md space-y-5 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6 shadow-lg sm:p-8"
      >
        <div className="flex items-center gap-3 font-bold">
          <BrandMark size={36} /> Kumiro Console
        </div>
        <h1 className="text-2xl font-bold">Signing in with {label}</h1>
        {error && <ErrorBanner message={error} />}
        {error ? (
          <Link to="/login" className={btn + " inline-block"}>
            Back to sign in
          </Link>
        ) : !state ? (
          <p aria-live="polite">Checking your sign-in…</p>
        ) : state.link_required ? (
          <div className="space-y-3" data-testid="oauth-link-required">
            <p className="text-sm text-[var(--text-muted)]">
              This {label} account uses the email of an existing invited identity. Accounts are
              never joined by email alone: link it from a workspace you can already open.
            </p>
            {accessOrgs === null ? (
              <p>Checking your invitation…</p>
            ) : accessOrgs.length === 0 ? (
              <p className="text-sm">
                Open the console through your Cloudflare Access invitation first, then sign in with{" "}
                {label} again to link it.
              </p>
            ) : (
              accessOrgs.map((org) => (
                <button
                  key={org.id}
                  type="button"
                  className={btn + " mr-2"}
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (!provider) return;
                      const access = await createHumanSession(org.id);
                      await finish(await linkOAuthIdentity(provider, org.id, access.token), "/");
                    })
                  }
                >
                  Link {label} to {org.name}
                </button>
              ))
            )}
          </div>
        ) : state.workspaces.length > 1 ? (
          <div className="space-y-2">
            <h2 className="text-base font-semibold">Your workspaces</h2>
            {state.workspaces.map((org) => (
              <button
                key={org.id}
                type="button"
                className={btn + " mr-2"}
                disabled={busy || org.status !== "active"}
                onClick={() =>
                  void run(async () => {
                    if (provider) await finish(await createOAuthSession(provider, org.id), "/");
                  })
                }
              >
                Open {org.name}
              </button>
            ))}
          </div>
        ) : state.workspaces.length === 1 ? (
          <p aria-live="polite">Opening your workspace…</p>
        ) : state.can_create ? (
          <form
            className="space-y-3"
            data-testid="oauth-onboarding"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = name.trim();
              if (!trimmed || !provider) return;
              void run(async () =>
                finish(await createOAuthWorkspace(provider, trimmed), "/onboarding"),
              );
            }}
          >
            <h2 className="text-lg font-semibold">
              Welcome{state.display_name ? `, ${state.display_name}` : ""}
            </h2>
            <p className="text-sm text-[var(--text-muted)]">
              Create your first workspace. You can invite your team and connect agents next.
            </p>
            <label className="block">
              Workspace name
              <input
                className={field}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={80}
                autoComplete="organization"
              />
            </label>
            <button className={btn} disabled={busy || !name.trim()}>
              {busy ? "Creating…" : "Create workspace"}
            </button>
          </form>
        ) : (
          <p>No workspace is available for this account.</p>
        )}
      </section>
    </main>
  );
}
function InvitedLogin({ sessionExpired, onSignedIn }: Props) {
  const location = useLocation(),
    navigate = useNavigate();
  const fixture =
    import.meta.env.VITE_LOCAL_FIXTURE === "true" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(window.location.hostname);
  const [orgs, setOrgs] = useState<Org[] | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [name, setName] = useState(""),
    [attempt, retry] = useState(0),
    [oauth, setOAuth] = useState(false);
  useEffect(() => {
    let current = true;
    if (!fixture)
      void oauthEnabled().then((on) => {
        if (current) setOAuth(on);
      });
    return () => {
      current = false;
    };
  }, [fixture]);
  useEffect(() => {
    let current = true;
    setOrgs(null);
    setError("");
    if (fixture) {
      if (location.pathname === "/" && !sessionExpired) {
        setBusy(true);
        void bootstrapLocalFixture()
          .then((res) => {
            if (current) {
              setHuman({
                orgId: res.organization.id,
                token: res.human.token,
                expiresAt: res.human.expires_at,
                displayName: res.human.display_name,
              });
              onSignedIn();
            }
          })
          .catch(() => {
            if (current) setError("Could not start the local demo.");
          })
          .finally(() => {
            if (current) setBusy(false);
          });
      }
    } else
      void listAccessOrganizations()
        .then((res) => {
          if (current) setOrgs(res.organizations);
        })
        .catch(() => {
          if (current)
            setError(
              "Could not verify an invited Access identity. Sign in with the invited account or contact the workspace owner.",
            );
        });
    return () => {
      current = false;
    };
  }, [fixture, location.pathname, sessionExpired, attempt, onSignedIn]);
  async function enter(org: Org, destination: string) {
    // Authentication is verified server-side; no browser email or client flag creates an invitation.
    await adoptSession(org.id, await createHumanSession(org.id));
    onSignedIn();
    void navigate(destination, { replace: true });
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch {
      setError(
        "The workspace request could not be completed. Verify your invitation and try again.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="console-grid-bg flex min-h-screen items-center justify-center bg-[var(--bg-canvas)] p-4 text-[var(--text-primary)]">
      <section
        data-testid="auth-login-card"
        className="w-full max-w-md space-y-5 rounded-2xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-6 shadow-lg sm:p-8"
      >
        <div className="flex items-center gap-3 font-bold">
          <BrandMark size={36} /> Kumiro Console
        </div>
        <div>
          <span className="font-mono text-xs text-[var(--text-muted)]">INVITED WORKSPACE</span>
          <h1 className="mt-2 text-2xl font-bold">Sign in to your workspace</h1>
          <p className="mt-2 text-sm text-[var(--text-muted)]">
            {oauth
              ? "Continue with Google or GitHub, or use the identity allowed by your Cloudflare Access invitation. There is no separate Kumiro password."
              : "Use the Google account or email one-time PIN allowed by your Cloudflare Access invitation. There is no public signup or separate Kumiro password."}
          </p>
        </div>
        {sessionExpired && <p role="status">Your session expired. Sign in again to continue.</p>}
        {!fixture && <OAuthButtons enabled={oauth} />}
        {error && !oauth && <ErrorBanner message={error} />}
        {fixture ? (
          <button
            type="button"
            className={btn}
            data-testid="enter-local-demo"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                const r = await bootstrapLocalFixture();
                setHuman({
                  orgId: r.organization.id,
                  token: r.human.token,
                  expiresAt: r.human.expires_at,
                  displayName: r.human.display_name,
                });
                onSignedIn();
                void navigate("/", { replace: true });
              })
            }
          >
            Open local demo
          </button>
        ) : orgs === null && error && oauth ? (
          <p className="text-xs text-[var(--text-muted)]" data-testid="access-not-invited">
            No Cloudflare Access invitation was found for this browser.
          </p>
        ) : orgs === null ? (
          <div aria-live="polite">
            {error ? (
              <button className={btn} onClick={() => retry((v) => v + 1)}>
                Check invitation again
              </button>
            ) : (
              "Checking your invitation…"
            )}
          </div>
        ) : orgs.length === 0 ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (!name.trim() || busy) return;
              void run(async () => {
                const org = await createInvitedWorkspace(name.trim());
                setOrgs([org]);
                await enter(org, "/onboarding");
              });
            }}
          >
            <h2 className="text-lg font-semibold">Create your invited workspace</h2>
            <p className="text-sm text-[var(--text-muted)]">
              Your invited identity has no workspace yet. Choose its organization name.
            </p>
            <label className="block">
              Organization name
              <input
                className={field}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={100}
                autoComplete="organization"
              />
            </label>
            <button className={btn} disabled={busy || !name.trim()}>
              {busy ? "Creating…" : "Create invited workspace"}
            </button>
          </form>
        ) : (
          <div className="space-y-2">
            <h2 className="text-base font-semibold">Your workspaces</h2>
            {orgs.map((org) => (
              <button
                key={org.id}
                type="button"
                className={btn + " mr-2"}
                disabled={busy || org.status !== "active"}
                onClick={() =>
                  void run(() => enter(org, destinationFrom(location.pathname, location.search)))
                }
              >
                Open {org.name}
              </button>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
