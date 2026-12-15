import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "./App";
import {
  ChangelogPage,
  DocsPage,
  HomePage,
  LandingLayout,
  LegalPage,
  PricingPage,
  SecurityPage,
} from "./landing";
import { SupportPage } from "./landing/SupportPage";
import { CONSOLE_BASE, CONSOLE_URL, isW6PersonaLandingEnabled } from "./shared/constants";

const W6PersonaRoute = lazy(() => import("./landing/W6PersonaPages"));

const page = (node: ReactNode) => <LandingLayout>{node}</LandingLayout>;

/** `/app/*` on the marketing host belongs to the console host. */
function ToConsole() {
  const location = useLocation();
  useEffect(() => {
    const rest = location.pathname.slice(CONSOLE_BASE.length);
    window.location.replace(CONSOLE_URL + rest + location.search);
  }, [location]);
  return null;
}

export default function LandingApp() {
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={page(<HomePage />)} />
        <Route path="/support" element={page(<SupportPage />)} />
        <Route path="/pricing" element={page(<PricingPage />)} />
        <Route
          path="/for/:persona"
          element={
            isW6PersonaLandingEnabled() ? (
              page(
                <Suspense fallback={null}>
                  <W6PersonaRoute />
                </Suspense>,
              )
            ) : (
              <Navigate to="/" replace />
            )
          }
        />
        <Route path="/docs" element={page(<DocsPage />)} />
        <Route path="/security" element={page(<SecurityPage />)} />
        <Route path="/changelog" element={page(<ChangelogPage />)} />
        <Route path="/privacy" element={page(<LegalPage kind="privacy" />)} />
        <Route path="/terms" element={page(<LegalPage kind="terms" />)} />
        <Route path="/refund" element={page(<LegalPage kind="refund" />)} />
        <Route path="/legal/commerce" element={page(<LegalPage kind="commerce" />)} />
        <Route path="/tokushoho" element={<Navigate to="/legal/commerce" replace />} />
        <Route path="/legal/privacy" element={<Navigate to="/privacy" replace />} />
        <Route path="/legal/terms" element={<Navigate to="/terms" replace />} />
        <Route path="/legal/refund" element={<Navigate to="/refund" replace />} />
        <Route path={`${CONSOLE_BASE}/*`} element={<ToConsole />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}
