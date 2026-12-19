import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "./App";
import ConsoleRoutes from "./console/ConsoleRoutes";
import { CONSOLE_BASE } from "./shared/constants";
import { preloadInitialLocale } from "./shared/i18n";

export { preloadInitialLocale };

const PublicReplayRoute = lazy(() => import("./replay/RoomReplayPage"));
const JoinRoute = lazy(() => import("./landing/JoinPage"));

/**
 * Paths used before the console moved under /app (the billing provider's return URL is
 * `/billing?checkout=…`, older OAuth returns use `/auth/callback`). Keep their query.
 */
const LEGACY = [
  "login",
  "signup",
  "auth/callback",
  "onboarding",
  "checkout",
  "billing",
  "rooms/*",
  "tasks",
  "agents",
  "prs",
  "approvals",
  "audit",
  "settings",
];

function Legacy() {
  const location = useLocation();
  return <Navigate to={CONSOLE_BASE + location.pathname + location.search} replace />;
}

export default function ConsoleApp() {
  return (
    <AppShell>
      <Routes>
        <Route path={`${CONSOLE_BASE}/*`} element={<ConsoleRoutes />} />
        <Route
          path="/join"
          element={
            <main className="min-h-screen bg-[var(--k-bg)]">
              <Suspense fallback={null}>
                <JoinRoute />
              </Suspense>
            </main>
          }
        />
        <Route
          path="/replay/:slug"
          element={
            <Suspense fallback={null}>
              <PublicReplayRoute />
            </Suspense>
          }
        />
        {LEGACY.map((p) => (
          <Route key={p} path={"/" + p} element={<Legacy />} />
        ))}
        <Route path="*" element={<Navigate to={CONSOLE_BASE} replace />} />
      </Routes>
    </AppShell>
  );
}
