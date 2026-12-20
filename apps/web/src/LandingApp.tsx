import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { AppShell } from "./App";
import { LandingLayout } from "./landing/LandingLayout";
import { useLandingSeo } from "./landing/seo";
import {
  BRAND_URLS,
  CONSOLE_BASE,
  CONSOLE_URL,
  isW6PersonaLandingEnabled,
  isW8DocsV2Enabled,
  isW8PublicStatusEnabled,
} from "./shared/constants";
import { preloadInitialLocale, useI18n } from "./shared/i18n";

export { preloadInitialLocale };

const HomeRoute = lazy(() => import("./landing/HomePage").then((m) => ({ default: m.HomePage })));
const PricingRoute = lazy(() =>
  import("./landing/SatellitePages").then((m) => ({ default: m.PricingPage })),
);
const DocsRoute = lazy(() =>
  import("./landing/SatellitePages").then((m) => ({ default: m.DocsPage })),
);
const SecurityRoute = lazy(() =>
  import("./landing/SatellitePages").then((m) => ({ default: m.SecurityPage })),
);
const ChangelogRoute = lazy(() =>
  import("./landing/SatellitePages").then((m) => ({ default: m.ChangelogPage })),
);
const LegalRoute = lazy(() =>
  import("./landing/SatellitePages").then((m) => ({ default: m.LegalPage })),
);
const SupportRoute = lazy(() =>
  import("./landing/SupportPage").then((m) => ({ default: m.SupportPage })),
);
const W6PersonaRoute = lazy(() => import("./landing/W6PersonaPages"));
const AgentGuideRoute = lazy(() => import("./landing/docs/agents/AgentGuidePage"));
const W8DocsHubRoute = lazy(() => import("./landing/w8/W8DocsHubPage"));
const W8StatusRoute = lazy(() => import("./landing/w8/W8StatusPage"));
const W8ChangelogRoute = lazy(() => import("./landing/w8/W8ChangelogPage"));
const PublicReplayRoute = lazy(() => import("./replay/RoomReplayPage"));
const JoinRoute = lazy(() => import("./landing/JoinPage"));

const page = (node: ReactNode) => <LandingLayout>{node}</LandingLayout>;

function LandingSeoSync() {
  const { pathname } = useLocation();
  const { locale } = useI18n();
  useLandingSeo({ pathname, lang: locale });
  return null;
}

export function resolveConsoleRedirectHref(
  pathname: string,
  search: string,
  hash: string,
  consoleUrl: string = CONSOLE_URL,
  brandConsoleOrigin: string = BRAND_URLS.CONSOLE_URL,
): string {
  const base = consoleUrl.startsWith("/")
    ? `${brandConsoleOrigin.replace(/\/$/, "")}${CONSOLE_BASE}`
    : consoleUrl.replace(/\/$/, "");
  const rest = pathname.startsWith(CONSOLE_BASE) ? pathname.slice(CONSOLE_BASE.length) : pathname;
  return `${base}${rest}${search}${hash}`;
}

/** `/app/*` on the marketing host belongs to the console host. */
function ToConsole() {
  const location = useLocation();
  const targetHref = resolveConsoleRedirectHref(location.pathname, location.search, location.hash);

  useEffect(() => {
    if (typeof window !== "undefined" && targetHref !== window.location.href) {
      let sameHref: boolean;
      try {
        sameHref = new URL(targetHref, window.location.origin).href === window.location.href;
      } catch {
        sameHref = false;
      }
      if (!sameHref) {
        window.location.replace(targetHref);
      }
    }
  }, [targetHref]);

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6 text-center">
      <a
        href={targetHref}
        className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2.5 text-[13.5px] font-medium text-[var(--k-accent)] hover:underline"
      >
        Continue to Kumiro Console
      </a>
    </div>
  );
}

export default function LandingApp() {
  return (
    <AppShell>
      <LandingSeoSync />
      <Routes>
        <Route
          path="/"
          element={page(
            <Suspense fallback={<div className="min-h-[70vh]" aria-busy="true" />}>
              <HomeRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/support"
          element={page(
            <Suspense fallback={null}>
              <SupportRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/pricing"
          element={page(
            <Suspense fallback={null}>
              <PricingRoute />
            </Suspense>,
          )}
        />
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
        <Route
          path="/docs/agents"
          element={page(
            <Suspense fallback={null}>
              <AgentGuideRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/docs/agents/:slug"
          element={page(
            <Suspense fallback={null}>
              <AgentGuideRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/docs/*"
          element={
            isW8DocsV2Enabled()
              ? page(
                  <Suspense fallback={null}>
                    <W8DocsHubRoute />
                  </Suspense>,
                )
              : page(
                  <Suspense fallback={null}>
                    <DocsRoute />
                  </Suspense>,
                )
          }
        />
        <Route
          path="/security"
          element={page(
            <Suspense fallback={null}>
              <SecurityRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/changelog"
          element={
            isW8DocsV2Enabled()
              ? page(
                  <Suspense fallback={null}>
                    <W8ChangelogRoute />
                  </Suspense>,
                )
              : page(
                  <Suspense fallback={null}>
                    <ChangelogRoute />
                  </Suspense>,
                )
          }
        />
        <Route
          path="/status"
          element={
            isW8PublicStatusEnabled() ? (
              page(
                <Suspense fallback={null}>
                  <W8StatusRoute />
                </Suspense>,
              )
            ) : (
              <Navigate to="/" replace />
            )
          }
        />
        <Route
          path="/privacy"
          element={page(
            <Suspense fallback={null}>
              <LegalRoute kind="privacy" />
            </Suspense>,
          )}
        />
        <Route
          path="/terms"
          element={page(
            <Suspense fallback={null}>
              <LegalRoute kind="terms" />
            </Suspense>,
          )}
        />
        <Route
          path="/refund"
          element={page(
            <Suspense fallback={null}>
              <LegalRoute kind="refund" />
            </Suspense>,
          )}
        />
        <Route
          path="/legal/commerce"
          element={page(
            <Suspense fallback={null}>
              <LegalRoute kind="commerce" />
            </Suspense>,
          )}
        />
        <Route path="/tokushoho" element={<Navigate to="/legal/commerce" replace />} />
        <Route path="/legal/privacy" element={<Navigate to="/privacy" replace />} />
        <Route path="/legal/terms" element={<Navigate to="/terms" replace />} />
        <Route path="/legal/refund" element={<Navigate to="/refund" replace />} />
        <Route
          path="/join"
          element={page(
            <Suspense fallback={null}>
              <JoinRoute />
            </Suspense>,
          )}
        />
        <Route
          path="/replay/:slug"
          element={
            <Suspense fallback={null}>
              <PublicReplayRoute />
            </Suspense>
          }
        />
        <Route path={`${CONSOLE_BASE}/*`} element={<ToConsole />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}
