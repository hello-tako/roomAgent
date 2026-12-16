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
import { useLandingSeo } from "./landing/seo";
import { SupportPage } from "./landing/SupportPage";
import {
  BRAND_URLS,
  CONSOLE_BASE,
  CONSOLE_URL,
  isW6PersonaLandingEnabled,
  isW8DocsV2Enabled,
  isW8PublicStatusEnabled,
} from "./shared/constants";
import { useI18n } from "./shared/i18n";

const W6PersonaRoute = lazy(() => import("./landing/W6PersonaPages"));
const W8DocsHubRoute = lazy(() => import("./landing/w8/W8DocsHubPage"));
const W8StatusRoute = lazy(() => import("./landing/w8/W8StatusPage"));
const W8ChangelogRoute = lazy(() => import("./landing/w8/W8ChangelogPage"));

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
        <Route
          path="/docs/*"
          element={
            isW8DocsV2Enabled()
              ? page(
                  <Suspense fallback={null}>
                    <W8DocsHubRoute />
                  </Suspense>,
                )
              : page(<DocsPage />)
          }
        />
        <Route path="/security" element={page(<SecurityPage />)} />
        <Route
          path="/changelog"
          element={
            isW8DocsV2Enabled()
              ? page(
                  <Suspense fallback={null}>
                    <W8ChangelogRoute />
                  </Suspense>,
                )
              : page(<ChangelogPage />)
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
