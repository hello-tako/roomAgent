import { lazy, Suspense, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { PageTransition } from "../shared/motion/PageTransition";
import { ThemeToggle } from "../shared/theme";
import {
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
import { AuthCallbackPage, AuthPage } from "./AuthFlowPages";
import { BillingPage, SettingsPage } from "./BillingAndSettingsPages";
import { CheckoutPage } from "./CheckoutPage";
import { ConsoleLayout } from "./ConsoleLayout";
import { OnboardingPage } from "./OnboardingPage";
import { OverviewPage } from "./OverviewPage";
import { McpDeviceApprovePage, McpOAuthConsentPage } from "./McpOAuthConsentPage";
import { ApprovalsPage, AuditPage, PullRequestsPage } from "./PullRequestsAndGovernancePages";
import { RoomPage } from "./RoomPage";
import { AgentsPage, TasksPage } from "./TasksAndAgentsPages";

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

function StandaloneThemeShell({ children }: { children: ReactNode }) {
  return (
    <div className="relative min-h-screen">
      <div className="fixed top-4 right-4 z-30">
        <ThemeToggle compact />
      </div>
      {children}
    </div>
  );
}

export default function ConsoleRoutes() {
  return (
    <PageTransition focus={false}>
      <Routes>
        <Route path="signup" element={studio ?? <AuthPage mode="signup" />} />
        <Route path="login" element={studio ?? <AuthPage mode="login" />} />
        <Route path="auth/callback" element={<AuthCallbackPage />} />
        <Route path="onboarding" element={studio ?? <OnboardingPage />} />
        {studio && <Route index element={studio} />}
        {studio && <Route path="rooms/:roomId?" element={studio} />}
        {studio && <Route path="rooms/:roomId/connect" element={studio} />}
        <Route path="checkout" element={<CheckoutPage />} />
        <Route
          path="oauth/mcp/consent"
          element={
            <StandaloneThemeShell>
              <McpOAuthConsentPage />
            </StandaloneThemeShell>
          }
        />
        <Route
          path="device"
          element={
            <StandaloneThemeShell>
              <McpDeviceApprovePage />
            </StandaloneThemeShell>
          }
        />

        <Route element={<ConsoleLayout />}>
          {!studio && <Route index element={<Navigate to="overview" replace />} />}
          <Route path="overview" element={<OverviewPage />} />
          {!studio && <Route path="rooms" element={<RoomPage />} />}
          <Route path={studio ? "rooms/:roomId/classic" : "rooms/:roomId"} element={<RoomPage />} />
          <Route path="tasks" element={<TasksPage />} />
          <Route path="agents" element={<AgentsPage />} />
          <Route path="prs" element={<PullRequestsPage />} />
          <Route path="approvals" element={<ApprovalsPage />} />
          <Route path="audit" element={<AuditPage />} />
          <Route path="billing" element={<BillingPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route
            path="v9-control"
            element={
              <Suspense
                fallback={
                  <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                    Loading V9 Control Center…
                  </div>
                }
              >
                <V9ControlCenterPage />
              </Suspense>
            }
          />
          <Route
            path="replays/:slug"
            element={
              <Suspense
                fallback={
                  <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                    Loading room replay…
                  </div>
                }
              >
                <RoomReplayPage inConsole />
              </Suspense>
            }
          />
          <Route
            path="runtime"
            element={
              <Suspense
                fallback={
                  <div className="p-6 text-[13px] text-[var(--k-text-muted)]">Loading runtime…</div>
                }
              >
                <W2RuntimePage initialTab="directory" />
              </Suspense>
            }
          />
          <Route
            path="directory"
            element={
              <Suspense
                fallback={
                  <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                    Loading directory…
                  </div>
                }
              >
                <W2RuntimePage initialTab="directory" />
              </Suspense>
            }
          />
          <Route
            path="collab"
            element={
              <Suspense
                fallback={
                  <div className="p-6 text-[13px] text-[var(--k-text-muted)]">Loading collab…</div>
                }
              >
                <W3CollabPage />
              </Suspense>
            }
          />
          <Route
            path="hub"
            element={
              isW6ConsoleV2Enabled() ? (
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">Loading hub…</div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading onboarding…
                    </div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading design system…
                    </div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading pack gallery…
                    </div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading integrations…
                    </div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading marketplace…
                    </div>
                  }
                >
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
                <Suspense
                  fallback={
                    <div className="p-6 text-[13px] text-[var(--k-text-muted)]">
                      Loading commercial…
                    </div>
                  }
                >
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
    </PageTransition>
  );
}
