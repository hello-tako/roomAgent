import { useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  bootstrapLocalFixture,
  createHumanSession,
  createInvitedWorkspace,
  fetchMe,
  listAccessOrganizations,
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
    [attempt, retry] = useState(0);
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
    const session = await createHumanSession(org.id);
    setHuman({
      orgId: org.id,
      token: session.token,
      expiresAt: session.expires_at,
      displayName: "Operator",
    });
    try {
      const me = await fetchMe(org.id);
      setHuman({
        orgId: org.id,
        token: session.token,
        expiresAt: session.expires_at,
        displayName: me.display_name,
      });
      onSignedIn();
      void navigate(destination, { replace: true });
    } catch {
      clearHuman();
      throw new Error("Sign-in failed.");
    }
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
            Use the Google account or email one-time PIN allowed by your Cloudflare Access
            invitation. There is no public signup or separate Kumiro password.
          </p>
        </div>
        {sessionExpired && <p role="status">Your session expired. Sign in again to continue.</p>}
        {error && <ErrorBanner message={error} />}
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
                  void run(() =>
                    enter(org, location.pathname === "/onboarding" ? "/onboarding" : "/"),
                  )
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
