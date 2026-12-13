import { Navigate, Route, Routes } from "react-router-dom";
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

export default function ConsoleRoutes() {
  return (
    <Routes>
      <Route path="signup" element={<AuthPage mode="signup" />} />
      <Route path="login" element={<AuthPage mode="login" />} />
      <Route path="auth/callback" element={<AuthCallbackPage />} />
      <Route path="onboarding" element={<OnboardingPage />} />
      <Route path="checkout" element={<CheckoutPage />} />
      <Route path="oauth/mcp/consent" element={<McpOAuthConsentPage />} />
      <Route path="app/device" element={<McpDeviceApprovePage />} />

      <Route element={<ConsoleLayout />}>
        <Route index element={<Navigate to="overview" replace />} />
        <Route path="overview" element={<OverviewPage />} />
        <Route path="rooms" element={<RoomPage />} />
        <Route path="rooms/:roomId" element={<RoomPage />} />
        <Route path="tasks" element={<TasksPage />} />
        <Route path="agents" element={<AgentsPage />} />
        <Route path="prs" element={<PullRequestsPage />} />
        <Route path="approvals" element={<ApprovalsPage />} />
        <Route path="audit" element={<AuditPage />} />
        <Route path="billing" element={<BillingPage />} />
        <Route path="settings" element={<SettingsPage />} />
      </Route>

      <Route path="*" element={<Navigate to="overview" replace />} />
    </Routes>
  );
}
