import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { getStoredSession, onTotpRequired, subscribeSession } from "../api/session";
import { LanguageSwitcher } from "../shared/i18n";
import { ThemeToggle } from "../shared/theme";
import {
  CONSOLE_URL,
  isSignupEnabled,
  isW4GalleryEnabled,
  isW4PacksEnabled,
  isW5IntegrationsEnabled,
  isW5MarketplaceEnabled,
  isW6ConsoleV2Enabled,
  isW6PackOnboardingEnabled,
  isW7BillingV2Enabled,
  isW7EnterpriseEnabled,
  isW7ReferralsEnabled,
  isW7TeamRbacV2Enabled,
  V7_UI,
} from "../shared/constants";
import { ConsoleLayout } from "./ConsoleLayout";

// All 9 core console pages are lazy-split so ConsoleApp initial JS stays ultra-lean (< 145 KB gz).
const AuthPage = lazy(() => import("./AuthFlowPages").then((m) => ({ default: m.AuthPage })));
const AuthCallbackPage = lazy(() =>
  import("./AuthFlowPages").then((m) => ({ default: m.AuthCallbackPage })),
);
const AuthTotpPage = lazy(() =>
  import("./AuthFlowPages").then((m) => ({ default: m.AuthTotpPage })),
);
const AuthLinkPage = lazy(() =>
  import("./AuthFlowPages").then((m) => ({ default: m.AuthLinkPage })),
);
const BillingPage = lazy(() =>
  import("./BillingAndSettingsPages").then((m) => ({ default: m.BillingPage })),
);
const SettingsPage = lazy(() =>
  import("./BillingAndSettingsPages").then((m) => ({ default: m.SettingsPage })),
);
const CheckoutPage = lazy(() =>
  import("./CheckoutPage").then((m) => ({ default: m.CheckoutPage })),
);
const OnboardingPage = lazy(() =>
  import("./OnboardingPage").then((m) => ({ default: m.OnboardingPage })),
);
const OverviewPage = lazy(() =>
  import("./OverviewPage").then((m) => ({ default: m.OverviewPage })),
);
const McpOAuthConsentPage = lazy(() =>
  import("./McpOAuthConsentPage").then((m) => ({ default: m.McpOAuthConsentPage })),
);
const McpDeviceApprovePage = lazy(() =>
  import("./McpOAuthConsentPage").then((m) => ({ default: m.McpDeviceApprovePage })),
);
const InviteAcceptPage = lazy(() =>
  import("./InviteAcceptPage").then((m) => ({ default: m.InviteAcceptPage })),
);
const PullRequestsPage = lazy(() =>
  import("./PullRequestsAndGovernancePages").then((m) => ({ default: m.PullRequestsPage })),
);
const ApprovalsPage = lazy(() =>
  import("./PullRequestsAndGovernancePages").then((m) => ({ default: m.ApprovalsPage })),
);
const AuditPage = lazy(() =>
  import("./PullRequestsAndGovernancePages").then((m) => ({ default: m.AuditPage })),
);
const RoomPage = lazy(() => import("./RoomPage").then((m) => ({ default: m.RoomPage })));
const TasksPage = lazy(() =>
  import("./TasksAndAgentsPages").then((m) => ({ default: m.TasksPage })),
);
const AgentsPage = lazy(() =>
  import("./TasksAndAgentsPages").then((m) => ({ default: m.AgentsPage })),
);

const W2RuntimePage = lazy(() => import("./W2RuntimePage"));
const W3CollabPage = lazy(() => import("./W3CollabPage"));
const W6DesignSystemPage = lazy(() => import("./W6DesignSystemPage"));
const W6WorkspaceHubPage = lazy(() => import("./W6WorkspaceHubPage"));
const W6PackOnboardingPage = lazy(() => import("./W6PackOnboardingPage"));
const W4PacksPage = lazy(() => import("./W4PacksPage"));
const W5IntegrationsPage = lazy(() => import("./W5IntegrationsPage"));
const W5MarketplacePage = lazy(() => import("./W5MarketplacePage"));
const W7CommercialPage = lazy(() => import("./W7CommercialPage"));
const V9ControlCenterPage = lazy(() => import("./V9ControlCenterPage"));
const RoomReplayPage = lazy(() => import("../replay/RoomReplayPage"));
const Studio = V7_UI ? lazy(() => import("../v7/Studio")) : null;
const studio = Studio && (
  <Suspense>
    <Studio />
  </Suspense>
);

function RouteLoading({ label }: { label: string }) {
  return <div className="p-6 text-[13px] text-[var(--k-text-muted)]">{label}</div>;
}

function AuthRouteFallback({ mode }: { mode: "login" | "signup" }) {
  const showAlternate = mode === "signup" || isSignupEnabled();
  const alternateHref = mode === "login" ? `${CONSOLE_URL}/signup` : `${CONSOLE_URL}/login`;
  const alternateLabel = mode === "login" ? "Create an account" : "Sign in";
  return (
    <div className="k-mesh-bg flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6">
      <div className="w-full max-w-md rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 text-center shadow-[var(--k-shadow-card)]">
        <div className="text-[14px] font-semibold text-[var(--k-text)]">
          {mode === "login" ? "Loading sign-in…" : "Loading sign-up…"}
        </div>
        {showAlternate && (
          <p className="mt-2 text-[12.5px] text-[var(--k-text-muted)]">
            <Link to={alternateHref} className="font-medium text-[var(--k-accent)] hover:underline">
              {alternateLabel}
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}

const AUTH_BYPASS_PATHS = new Set([
  `${CONSOLE_URL}/login`,
  `${CONSOLE_URL}/signup`,
  `${CONSOLE_URL}/auth/callback`,
  `${CONSOLE_URL}/auth/totp`,
  `${CONSOLE_URL}/auth/link`,
]);

function TotpRedirectBridge() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const redirectIfNeeded = () => {
      if (AUTH_BYPASS_PATHS.has(location.pathname)) return;
      const current = `${location.pathname}${location.search}`;
      const target =
        current.startsWith(`${CONSOLE_URL}/`) && !current.startsWith(`${CONSOLE_URL}/auth/totp`)
          ? `${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(current)}`
          : `${CONSOLE_URL}/auth/totp`;
      void navigate(target, { replace: true });
    };
    if (getStoredSession()?.totpRequired === true) {
      redirectIfNeeded();
    }
    const unsubTotp = onTotpRequired(redirectIfNeeded);
    const unsubSession = subscribeSession(() => {
      if (getStoredSession()?.totpRequired === true) {
        redirectIfNeeded();
      }
    });
    return () => {
      unsubTotp();
      unsubSession();
    };
  }, [location.pathname, location.search, navigate]);
  return null;
}

function StandaloneThemeShell({ children }: { children: ReactNode }) {
  return (
    <div className="relative min-h-screen">
      <div className="fixed top-4 right-4 z-30 flex items-center gap-2">
        <LanguageSwitcher compact />
        <ThemeToggle compact />
      </div>
      {children}
    </div>
  );
}

export default function ConsoleRoutes() {
  return (
    <>
      <TotpRedirectBridge />
      <Routes>
        <Route
          path="signup"
          element={
            isSignupEnabled() && studio ? (
              studio
            ) : (
              <Suspense fallback={<AuthRouteFallback mode="signup" />}>
                <AuthPage mode="signup" />
              </Suspense>
            )
          }
        />
        <Route
          path="login"
          element={
            studio ?? (
              <Suspense fallback={<AuthRouteFallback mode="login" />}>
                <AuthPage mode="login" />
              </Suspense>
            )
          }
        />
        <Route
          path="auth/callback"
          element={
            <Suspense fallback={<RouteLoading label="Completing sign-in…" />}>
              <AuthCallbackPage />
            </Suspense>
          }
        />
        <Route
          path="auth/totp"
          element={
            <Suspense fallback={<RouteLoading label="Loading two-factor verification…" />}>
              <AuthTotpPage />
            </Suspense>
          }
        />
        <Route
          path="auth/link"
          element={
            <Suspense fallback={<RouteLoading label="Loading account link…" />}>
              <AuthLinkPage />
            </Suspense>
          }
        />
        <Route
          path="onboarding"
          element={
            studio ?? (
              <Suspense fallback={<RouteLoading label="Loading onboarding…" />}>
                <OnboardingPage />
              </Suspense>
            )
          }
        />
        {studio && <Route index element={studio} />}
        {studio && <Route path="rooms/:roomId?" element={studio} />}
        {studio && <Route path="rooms/:roomId/connect" element={studio} />}
        <Route
          path="checkout"
          element={
            <Suspense fallback={<RouteLoading label="Loading checkout…" />}>
              <CheckoutPage />
            </Suspense>
          }
        />
        <Route
          path="oauth/mcp/consent"
          element={
            <StandaloneThemeShell>
              <Suspense fallback={<RouteLoading label="Loading MCP authorization…" />}>
                <McpOAuthConsentPage />
              </Suspense>
            </StandaloneThemeShell>
          }
        />
        <Route
          path="device"
          element={
            <StandaloneThemeShell>
              <Suspense fallback={<RouteLoading label="Loading device verification…" />}>
                <McpDeviceApprovePage />
              </Suspense>
            </StandaloneThemeShell>
          }
        />
        <Route
          path="invite/:token"
          element={
            <StandaloneThemeShell>
              <Suspense fallback={<RouteLoading label="Loading invitation…" />}>
                <InviteAcceptPage />
              </Suspense>
            </StandaloneThemeShell>
          }
        />

        <Route element={<ConsoleLayout />}>
          {!studio && <Route index element={<Navigate to="overview" replace />} />}
          <Route
            path="overview"
            element={
              <Suspense fallback={<RouteLoading label="Loading overview…" />}>
                <OverviewPage />
              </Suspense>
            }
          />
          {!studio && (
            <Route
              path="rooms"
              element={
                <Suspense fallback={<RouteLoading label="Loading room studio…" />}>
                  <RoomPage />
                </Suspense>
              }
            />
          )}
          <Route
            path={studio ? "rooms/:roomId/classic" : "rooms/:roomId"}
            element={
              <Suspense fallback={<RouteLoading label="Loading room studio…" />}>
                <RoomPage />
              </Suspense>
            }
          />
          <Route
            path="tasks"
            element={
              <Suspense fallback={<RouteLoading label="Loading tasks…" />}>
                <TasksPage />
              </Suspense>
            }
          />
          <Route
            path="agents"
            element={
              <Suspense fallback={<RouteLoading label="Loading agents…" />}>
                <AgentsPage />
              </Suspense>
            }
          />
          <Route
            path="prs"
            element={
              <Suspense fallback={<RouteLoading label="Loading pull requests…" />}>
                <PullRequestsPage />
              </Suspense>
            }
          />
          <Route
            path="approvals"
            element={
              <Suspense fallback={<RouteLoading label="Loading approvals…" />}>
                <ApprovalsPage />
              </Suspense>
            }
          />
          <Route
            path="audit"
            element={
              <Suspense fallback={<RouteLoading label="Loading audit log…" />}>
                <AuditPage />
              </Suspense>
            }
          />
          <Route
            path="billing"
            element={
              <Suspense fallback={<RouteLoading label="Loading billing…" />}>
                <BillingPage />
              </Suspense>
            }
          />
          <Route
            path="settings"
            element={
              <Suspense fallback={<RouteLoading label="Loading settings…" />}>
                <SettingsPage />
              </Suspense>
            }
          />
          <Route
            path="v9-control"
            element={
              <Suspense fallback={<RouteLoading label="Loading V9/V10 Control Center…" />}>
                <V9ControlCenterPage />
              </Suspense>
            }
          />
          <Route
            path="replays/:slug"
            element={
              <Suspense fallback={<RouteLoading label="Loading room replay…" />}>
                <RoomReplayPage inConsole />
              </Suspense>
            }
          />
          <Route
            path="runtime"
            element={
              <Suspense fallback={<RouteLoading label="Loading runtime…" />}>
                <W2RuntimePage initialTab="directory" />
              </Suspense>
            }
          />
          <Route
            path="directory"
            element={
              <Suspense fallback={<RouteLoading label="Loading directory…" />}>
                <W2RuntimePage initialTab="directory" />
              </Suspense>
            }
          />
          <Route
            path="collab"
            element={
              <Suspense fallback={<RouteLoading label="Loading collab…" />}>
                <W3CollabPage />
              </Suspense>
            }
          />
          <Route
            path="hub"
            element={
              isW6ConsoleV2Enabled() ? (
                <Suspense fallback={<RouteLoading label="Loading hub…" />}>
                  <W6WorkspaceHubPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="onboarding-v2"
            element={
              isW6PackOnboardingEnabled() ? (
                <Suspense fallback={<RouteLoading label="Loading onboarding…" />}>
                  <W6PackOnboardingPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="design-system"
            element={
              isW6ConsoleV2Enabled() ? (
                <Suspense fallback={<RouteLoading label="Loading design system…" />}>
                  <W6DesignSystemPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="packs"
            element={
              isW4GalleryEnabled() || isW4PacksEnabled() ? (
                <Suspense fallback={<RouteLoading label="Loading pack gallery…" />}>
                  <W4PacksPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="integrations"
            element={
              isW5IntegrationsEnabled() ? (
                <Suspense fallback={<RouteLoading label="Loading integrations…" />}>
                  <W5IntegrationsPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="marketplace"
            element={
              isW5MarketplaceEnabled() ? (
                <Suspense fallback={<RouteLoading label="Loading marketplace…" />}>
                  <W5MarketplacePage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
          <Route
            path="commercial"
            element={
              isW7BillingV2Enabled() ||
              isW7TeamRbacV2Enabled() ||
              isW7EnterpriseEnabled() ||
              isW7ReferralsEnabled() ? (
                <Suspense fallback={<RouteLoading label="Loading commercial…" />}>
                  <W7CommercialPage />
                </Suspense>
              ) : (
                <Navigate to="overview" replace />
              )
            }
          />
        </Route>

        <Route path="*" element={<Navigate to="overview" replace />} />
      </Routes>
    </>
  );
}
