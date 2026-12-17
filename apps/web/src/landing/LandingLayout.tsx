import { ArrowRight, Menu, X } from "lucide-react";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  getSession,
  hasSignedInHintCookie,
  readReferralCode,
  rememberReferralCode,
  subscribeSession,
} from "../api/session-probe";
import { KumiroWordmark } from "../shared/brand";
import {
  CONSOLE_URL,
  isSignupEnabled,
  isW6PersonaLandingEnabled,
  isW8PublicStatusEnabled,
  SUPPORT_EMAIL,
} from "../shared/constants";
import { LanguageSwitcher, useI18n, type Locale } from "../shared/i18n";
import { ConvergenceRoomIcon } from "../shared/kumiro-icons";
import { PageTransition } from "../shared/motion/PageTransition";
import { ThemeToggle } from "../shared/theme";
import { navigateWithTransition } from "../shared/ui";
import "./v8.css";
import "./satellites.css";

const FOOTER_LOCALE_FALLBACKS: Record<
  Locale,
  {
    tagline: string;
    solutionsHeading: string;
    legalHeading: string;
    contactLabel: string;
    dodoTagline: string;
  }
> = {
  en: {
    tagline: "Shared rooms for people, personal assistants, and coding agents.",
    solutionsHeading: "Solutions",
    legalHeading: "Legal",
    contactLabel: "Contact:",
    dodoTagline: "Dodo Payments - 14-day trial - 100% 14-day refund",
  },
  vi: {
    tagline: "Phòng làm việc chung cho con người, trợ lý cá nhân và agent lập trình.",
    solutionsHeading: "Giải pháp",
    legalHeading: "Pháp lý",
    contactLabel: "Liên hệ:",
    dodoTagline: "Dodo Payments - Dùng thử 14 ngày - Hoàn tiền 100% trong 14 ngày",
  },
  ja: {
    tagline: "人とパーソナルAI・コーディングエージェントのための共有ルーム。",
    solutionsHeading: "ソリューション",
    legalHeading: "法務情報",
    contactLabel: "お問い合わせ:",
    dodoTagline: "Dodo Payments - 14日間無料トライアル - 14日間100%返金保証",
  },
};

export function LandingLayout({ children }: { children: ReactNode }) {
  const { locale, t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const [signedIn, setSignedIn] = useState(() => hasSignedInHintCookie());
  const [mobileOpen, setMobileOpen] = useState(false);

  const footerExtra = t.footer as unknown as Record<string, string | undefined>;
  const footerFallback = FOOTER_LOCALE_FALLBACKS[locale] ?? FOOTER_LOCALE_FALLBACKS.en;
  const solutionsHeading = footerExtra.solutionsHeading || footerFallback.solutionsHeading;
  const legalHeading = footerExtra.legalHeading || footerFallback.legalHeading;
  const rawContactLabel = (footerExtra.contactLabel || footerFallback.contactLabel).trim();
  const contactLabel = /[:：]$/.test(rawContactLabel) ? rawContactLabel : `${rawContactLabel}:`;
  const dodoTagline = footerExtra.dodoTagline || footerFallback.dodoTagline;

  useEffect(() => {
    let active = true;
    const sync = () => {
      if (hasSignedInHintCookie()) {
        if (active) setSignedIn(true);
        return;
      }
      void getSession().then((s) => {
        if (active) setSignedIn(Boolean(s));
      });
    };
    sync();
    const unsub = subscribeSession(sync);
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  const navLinks: Array<{ to: string; label: string; isProduct?: boolean }> = [
    { to: "/#how-it-works", label: t.nav.product, isProduct: true },
    { to: "/pricing", label: t.nav.pricing },
    { to: "/docs", label: t.nav.docs },
    { to: "/security", label: t.nav.security },
    { to: "/changelog", label: t.nav.changelog },
  ];

  const showSolutions = isW6PersonaLandingEnabled();
  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (/^[A-Za-z0-9_-]{2,64}$/.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const authHref = (route: "login" | "signup") =>
    `${CONSOLE_URL}/${route}${activeRef ? `?ref=${encodeURIComponent(activeRef)}` : ""}`;
  const loginHref = authHref("login");
  const signupHref = authHref("signup");

  const go = (to: string) => {
    navigateWithTransition(navigate, to);
  };

  const handleMobileConsoleClick = (e: MouseEvent<HTMLAnchorElement>, target: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    setMobileOpen(false);
    go(target);
  };

  const goProduct = () => {
    setMobileOpen(false);
    if (location.pathname === "/") {
      const target = document.getElementById("how-it-works") ?? document.getElementById("story");
      if (target) {
        target.scrollIntoView({
          behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
            ? "instant"
            : "smooth",
          block: "start",
        });
        return;
      }
    }
    go("/#how-it-works");
  };

  return (
    <div
      translate="no"
      className="notranslate v8-landing min-h-screen bg-[var(--k-bg)] text-[var(--k-text)]"
    >
      <header className="sticky top-0 z-[80] isolate border-b border-[var(--k-border)] bg-[var(--k-header-bg)] shadow-[var(--k-shadow-xs)] backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1240px] items-center justify-between gap-4 px-4 sm:px-6">
          <Link
            to="/"
            aria-label="Kumiro home"
            className="k-btn-compact flex items-center rounded-xl py-1 transition-opacity hover:opacity-90"
          >
            <KumiroWordmark size={28} />
          </Link>

          <nav
            aria-label="Primary navigation"
            className="hidden items-center gap-1 rounded-full border border-[var(--k-border)] bg-[var(--k-surface-glass)] p-1 shadow-[var(--k-shadow-xs)] lg:flex"
          >
            {navLinks.map((item) => {
              const active = item.isProduct
                ? location.pathname === "/" &&
                  (location.hash === "#how-it-works" || location.hash === "#story")
                : location.pathname === item.to ||
                  (item.to === "/docs" && location.pathname.startsWith("/docs/"));
              return item.isProduct ? (
                <button
                  key={item.to}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={goProduct}
                  className="k-nav-pill k-btn-compact"
                >
                  {item.label}
                </button>
              ) : (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={active ? "page" : undefined}
                  className="k-nav-pill k-btn-compact"
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="flex items-center gap-2">
            <div className="hidden lg:flex">
              <LanguageSwitcher compact />
            </div>
            <ThemeToggle compact />
            <div className="hidden items-center gap-2 lg:flex">
              <span className="h-5 w-px bg-[var(--k-border)]" aria-hidden="true" />
              {signedIn ? (
                <button
                  type="button"
                  onClick={() => go(CONSOLE_URL)}
                  className="k-btn-primary k-btn-compact whitespace-nowrap px-4 py-2 text-[13px]"
                >
                  {t.nav.openConsole}
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => go(loginHref)}
                    className={
                      signupOpen
                        ? "k-btn-compact whitespace-nowrap rounded-xl px-3 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                        : "k-btn-primary k-btn-compact whitespace-nowrap px-4 py-2 text-[13px]"
                    }
                  >
                    {t.nav.signIn}
                  </button>
                  {signupOpen && (
                    <button
                      type="button"
                      onClick={() => go(signupHref)}
                      className="k-btn-primary k-btn-compact whitespace-nowrap px-4 py-2 text-[13px]"
                    >
                      {t.nav.startFree}
                    </button>
                  )}
                </>
              )}
            </div>

            <button
              type="button"
              aria-label="Toggle navigation menu"
              aria-expanded={mobileOpen}
              onClick={() => setMobileOpen((v) => !v)}
              className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] text-[var(--k-text)] shadow-[var(--k-shadow-xs)] lg:hidden"
            >
              {mobileOpen ? (
                <X className="h-5 w-5" aria-hidden="true" />
              ) : (
                <Menu className="h-5 w-5" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {mobileOpen && (
          <div className="border-t border-[var(--k-border)] bg-[var(--k-surface)] px-4 py-4 shadow-[var(--k-shadow-float)] lg:hidden">
            <div className="flex flex-col gap-1.5">
              {navLinks.map((item) =>
                item.isProduct ? (
                  <button
                    key={item.to}
                    type="button"
                    onClick={goProduct}
                    className="k-mobile-nav-item"
                  >
                    {item.label}
                  </button>
                ) : (
                  <Link key={item.to} to={item.to} className="k-mobile-nav-item">
                    {item.label}
                  </Link>
                ),
              )}
              <div className="my-2 flex items-center justify-between gap-2 border-t border-[var(--k-border)] pt-3">
                <LanguageSwitcher />
              </div>
              {signedIn ? (
                <a
                  href={CONSOLE_URL}
                  onClick={(e) => handleMobileConsoleClick(e, CONSOLE_URL)}
                  className="rounded-xl bg-[var(--k-accent)] px-4 py-3 text-center text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)]"
                >
                  {t.nav.openConsole}
                </a>
              ) : (
                <div className={signupOpen ? "grid grid-cols-2 gap-2.5" : "grid grid-cols-1"}>
                  <a
                    href={loginHref}
                    onClick={(e) => handleMobileConsoleClick(e, loginHref)}
                    className={
                      signupOpen
                        ? "rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-3 text-center text-[13.5px] font-medium text-[var(--k-text)]"
                        : "rounded-xl bg-[var(--k-accent)] px-3 py-3 text-center text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)]"
                    }
                  >
                    {t.nav.signIn}
                  </a>
                  {signupOpen && (
                    <a
                      href={signupHref}
                      onClick={(e) => handleMobileConsoleClick(e, signupHref)}
                      className="rounded-xl bg-[var(--k-accent)] px-3 py-3 text-center text-[13.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)]"
                    >
                      {t.nav.startFree}
                    </a>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      <main className="relative z-0">
        <PageTransition focus={location.pathname !== "/"}>{children}</PageTransition>
      </main>

      <footer className="relative isolate overflow-hidden border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)]">
        <div
          className="k-grid-bg pointer-events-none absolute inset-x-0 top-0 h-44 opacity-50"
          aria-hidden="true"
        />
        <div className="k-prism-rule h-[2px] w-full opacity-75" aria-hidden="true" />
        <div className="relative mx-auto max-w-[1240px] px-4 py-10 sm:px-6">
          <div data-testid="landing-footer-grid" className="grid grid-cols-1 gap-8 md:grid-cols-12">
            <div
              data-footer-col="brand"
              className={showSolutions ? "md:col-span-4" : "md:col-span-6"}
            >
              <KumiroWordmark size={26} />
              <p className="mt-3 max-w-sm text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                {footerFallback.tagline}
              </p>

              <div className="mt-4 inline-flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 font-mono text-[11px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-xs)]">
                <ConvergenceRoomIcon size={14} className="text-[var(--k-accent)]" />
                <span>MCP | A2A | Email | Webhook</span>
              </div>

              <div className="mt-3.5 font-mono text-[12px] text-[var(--k-text-muted)]">
                {contactLabel}{" "}
                <Link
                  to="/support"
                  className="text-[var(--k-text-secondary)] underline decoration-[var(--k-border-strong)] underline-offset-4 transition-colors hover:text-[var(--k-accent)]"
                >
                  {locale === "vi" ? "Hỗ trợ" : locale === "ja" ? "サポート" : "Support"} |{" "}
                  {SUPPORT_EMAIL}
                </Link>
              </div>
            </div>

            <div
              data-footer-col="product"
              className={showSolutions ? "md:col-span-2" : "md:col-span-3"}
            >
              <div className="k-footer-heading">{t.nav.product}</div>
              <ul className="k-footer-list">
                <li>
                  <Link to="/pricing">{t.nav.pricing}</Link>
                </li>
                <li>
                  <Link to="/docs">{t.nav.docs}</Link>
                </li>
                <li>
                  <Link to="/security">{t.nav.security}</Link>
                </li>
                <li>
                  <Link to="/changelog">{t.nav.changelog}</Link>
                </li>
                {isW8PublicStatusEnabled() && (
                  <li>
                    <Link to="/status">{t.footer.statusLink}</Link>
                  </li>
                )}
              </ul>
            </div>

            {showSolutions && (
              <div data-footer-col="solutions" className="md:col-span-3">
                <div className="k-footer-heading">{solutionsHeading}</div>
                <ul className="k-footer-list">
                  {(["dev", "creator", "commerce", "research", "support", "agency"] as const).map(
                    (id) => (
                      <li key={id}>
                        <Link to={`/for/${id}`}>{t.w6.personas[id].title}</Link>
                      </li>
                    ),
                  )}
                </ul>
              </div>
            )}

            <div data-footer-col="legal" className="md:col-span-3">
              <div className="k-footer-heading">{legalHeading}</div>
              <ul className="k-footer-list">
                <li>
                  <Link to="/privacy">{t.footer.privacy}</Link>
                </li>
                <li>
                  <Link to="/terms">{t.footer.terms}</Link>
                </li>
                <li>
                  <Link to="/refund">{t.footer.refund}</Link>
                </li>
                <li>
                  <Link to="/legal/commerce">{t.footer.commerce}</Link>
                </li>
              </ul>
            </div>
          </div>

          <div className="mt-8 flex flex-col items-start justify-between gap-3 border-t border-[var(--k-border)] pt-5 text-[12.5px] text-[var(--k-text-muted)] sm:flex-row sm:items-center">
            <span>{t.footer.copyright}</span>
            <span className="font-mono text-[11.5px]">{dodoTagline}</span>
          </div>
        </div>
      </footer>
    </div>
  );
}
