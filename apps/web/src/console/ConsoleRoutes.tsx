import { lazy, Suspense, useEffect, type ReactNode } from "react";
import { Link, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { getStoredSession, onTotpRequired, subscribeSession } from "../api/session";
import {
  CONSOLE_URL,
  isSignupEnabled,
  isW4GalleryEnabled,
  isW4PacksEnabled,
  isW5MarketplaceEnabled,
} from "../shared/constants";
import { LanguageSwitcher, useOptionalLocale, type Locale } from "../shared/i18n";
import { ThemeToggle } from "../shared/theme";
import { ConsoleLayout } from "./ConsoleLayout";

// All core console pages are lazy-split so the console bundle stays lean.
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

const W3CollabPage = lazy(() => import("./W3CollabPage"));
const W4PacksPage = lazy(() => import("./W4PacksPage"));
const W5IntegrationsPage = lazy(() => import("./W5IntegrationsPage"));
const W5MarketplacePage = lazy(() => import("./W5MarketplacePage"));
const V9ControlCenterPage = lazy(() => import("./V9ControlCenterPage"));
const RoomReplayPage = lazy(() => import("../replay/RoomReplayPage"));
const JoinPage = lazy(() => import("../landing/JoinPage"));

const LOADING_COPY = {
  en: {
    authCallback: "Completing sign-in…",
    authTotp: "Loading two-factor verification…",
    authLink: "Loading account link…",
    onboarding: "Loading onboarding…",
    checkout: "Loading checkout…",
    mcpConsent: "Loading MCP authorization…",
    device: "Loading device verification…",
    invite: "Loading invitation…",
    join: "Loading pairing instructions…",
    overview: "Loading overview…",
    room: "Loading room…",
    tasks: "Loading tasks…",
    agents: "Loading agents…",
    prs: "Loading pull requests…",
    approvals: "Loading approvals…",
    audit: "Loading audit log…",
    billing: "Loading billing…",
    settings: "Loading settings…",
    advancedControls: "Loading advanced controls…",
    replay: "Loading room replay…",
    collab: "Loading workspace docs…",
    packs: "Loading starter packs…",
    integrations: "Loading integrations…",
    marketplace: "Loading marketplace…",
    loadingSignIn: "Loading sign-in…",
    loadingSignUp: "Loading sign-up…",
    createAccount: "Create an account",
    signIn: "Sign in",
  },
  vi: {
    authCallback: "Đang hoàn tất đăng nhập…",
    authTotp: "Đang tải xác thực 2 bước…",
    authLink: "Đang tải liên kết tài khoản…",
    onboarding: "Đang tải thiết lập ban đầu…",
    checkout: "Đang tải thanh toán…",
    mcpConsent: "Đang tải cấp quyền MCP…",
    device: "Đang tải xác minh thiết bị…",
    invite: "Đang tải lời mời…",
    join: "Đang tải hướng dẫn ghép nối…",
    overview: "Đang tải tổng quan…",
    room: "Đang tải phòng…",
    tasks: "Đang tải công việc…",
    agents: "Đang tải agent…",
    prs: "Đang tải pull request…",
    approvals: "Đang tải phê duyệt…",
    audit: "Đang tải nhật ký kiểm tra…",
    billing: "Đang tải gói và thanh toán…",
    settings: "Đang tải cài đặt…",
    advancedControls: "Đang tải điều khiển nâng cao…",
    replay: "Đang tải bản phát lại phòng…",
    collab: "Đang tải tài liệu cộng tác…",
    packs: "Đang tải gói khởi tạo…",
    integrations: "Đang tải tích hợp…",
    marketplace: "Đang tải kho tiện ích…",
    loadingSignIn: "Đang tải đăng nhập…",
    loadingSignUp: "Đang tải đăng ký…",
    createAccount: "Tạo tài khoản",
    signIn: "Đăng nhập",
  },
  ja: {
    authCallback: "サインインを完了しています…",
    authTotp: "2段階認証を読み込んでいます…",
    authLink: "アカウント連携を読み込んでいます…",
    onboarding: "初期設定を読み込んでいます…",
    checkout: "チェックアウトを読み込んでいます…",
    mcpConsent: "MCP認可を読み込んでいます…",
    device: "デバイス確認を読み込んでいます…",
    invite: "招待を読み込んでいます…",
    join: "連携手順を読み込んでいます…",
    overview: "概要を読み込んでいます…",
    room: "ルームを読み込んでいます…",
    tasks: "タスクを読み込んでいます…",
    agents: "エージェントを読み込んでいます…",
    prs: "プルリクエストを読み込んでいます…",
    approvals: "承認を読み込んでいます…",
    audit: "監査ログを読み込んでいます…",
    billing: "プランと請求を読み込んでいます…",
    settings: "設定を読み込んでいます…",
    advancedControls: "詳細コントロールを読み込んでいます…",
    replay: "ルームリプレイを読み込んでいます…",
    collab: "コラボドキュメントを読み込んでいます…",
    packs: "スターターパックを読み込んでいます…",
    integrations: "連携を読み込んでいます…",
    marketplace: "マーケットプレイスを読み込んでいます…",
    loadingSignIn: "サインインを読み込んでいます…",
    loadingSignUp: "サインアップを読み込んでいます…",
    createAccount: "アカウントを作成",
    signIn: "サインイン",
  },
} as const satisfies Record<Locale, Record<string, string>>;

function RouteLoading({ label }: { label: string }) {
  return <div className="p-6 text-[13px] text-[var(--k-text-muted)]">{label}</div>;
}

function AuthRouteFallback({ mode }: { mode: "login" | "signup" }) {
  const locale = useOptionalLocale();
  const copy = LOADING_COPY[locale] ?? LOADING_COPY.en;
  const showAlternate = mode === "signup" || isSignupEnabled();
  const alternateHref = mode === "login" ? `${CONSOLE_URL}/signup` : `${CONSOLE_URL}/login`;
  const alternateLabel = mode === "login" ? copy.createAccount : copy.signIn;
  return (
    <div className="k-mesh-bg flex min-h-screen items-center justify-center bg-[var(--k-bg)] p-6">
      <div className="w-full max-w-md rounded-[22px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 text-center shadow-[var(--k-shadow-card)]">
        <div className="text-[14px] font-semibold text-[var(--k-text)]">
          {mode === "login" ? copy.loadingSignIn : copy.loadingSignUp}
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
  `${CONSOLE_URL}/join`,
]);

function TotpRedirectBridge() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    const redirectIfNeeded = () => {
      const normalizedPath = location.pathname.replace(/\/+$/, "") || "/";
      if (AUTH_BYPASS_PATHS.has(normalizedPath)) return;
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
    <div className="relative min-h-screen bg-[var(--k-bg)]">
      <header className="absolute top-4 right-4 z-30 flex items-center gap-2">
        <LanguageSwitcher compact />
        <ThemeToggle compact />
      </header>
      {children}
    </div>
  );
}

function lazyRoute(element: ReactNode, label: string) {
  return <Suspense fallback={<RouteLoading label={label} />}>{element}</Suspense>;
}

export function StandaloneJoinPage() {
  const locale = useOptionalLocale();
  return (
    <StandaloneThemeShell>
      <main className="pt-16">{lazyRoute(<JoinPage />, LOADING_COPY[locale].join)}</main>
    </StandaloneThemeShell>
  );
}

export default function ConsoleRoutes() {
  const locale = useOptionalLocale();
  const copy = LOADING_COPY[locale] ?? LOADING_COPY.en;

  return (
    <>
      <TotpRedirectBridge />
      <Routes>
        <Route
          path="signup"
          element={
            <Suspense fallback={<AuthRouteFallback mode="signup" />}>
              <AuthPage mode="signup" />
            </Suspense>
          }
        />
        <Route
          path="login"
          element={
            <Suspense fallback={<AuthRouteFallback mode="login" />}>
              <AuthPage mode="login" />
            </Suspense>
          }
        />
        <Route path="auth/callback" element={lazyRoute(<AuthCallbackPage />, copy.authCallback)} />
        <Route path="auth/totp" element={lazyRoute(<AuthTotpPage />, copy.authTotp)} />
        <Route path="auth/link" element={lazyRoute(<AuthLinkPage />, copy.authLink)} />
        <Route path="onboarding" element={lazyRoute(<OnboardingPage />, copy.onboarding)} />
        <Route path="checkout" element={lazyRoute(<CheckoutPage />, copy.checkout)} />
        <Route
          path="oauth/mcp/consent"
          element={
            <StandaloneThemeShell>
              {lazyRoute(<McpOAuthConsentPage />, copy.mcpConsent)}
            </StandaloneThemeShell>
          }
        />
        <Route
          path="device"
          element={
            <StandaloneThemeShell>
              {lazyRoute(<McpDeviceApprovePage />, copy.device)}
            </StandaloneThemeShell>
          }
        />
        <Route
          path="invite/:token"
          element={
            <StandaloneThemeShell>
              {lazyRoute(<InviteAcceptPage />, copy.invite)}
            </StandaloneThemeShell>
          }
        />
        <Route path="join" element={<StandaloneJoinPage />} />

        <Route element={<ConsoleLayout />}>
          <Route index element={<Navigate to="overview" replace />} />
          <Route path="overview" element={lazyRoute(<OverviewPage />, copy.overview)} />
          <Route path="rooms" element={lazyRoute(<RoomPage />, copy.room)} />
          <Route path="rooms/:roomId" element={lazyRoute(<RoomPage />, copy.room)} />
          <Route path="tasks" element={lazyRoute(<TasksPage />, copy.tasks)} />
          <Route path="agents" element={lazyRoute(<AgentsPage />, copy.agents)} />
          <Route
            path="integrations"
            element={lazyRoute(<W5IntegrationsPage />, copy.integrations)}
          />
          <Route path="billing" element={lazyRoute(<BillingPage />, copy.billing)} />
          <Route path="settings" element={lazyRoute(<SettingsPage />, copy.settings)} />

          {/* Secondary routes retained for direct links and flags */}
          <Route path="prs" element={lazyRoute(<PullRequestsPage />, copy.prs)} />
          <Route path="approvals" element={lazyRoute(<ApprovalsPage />, copy.approvals)} />
          <Route path="audit" element={lazyRoute(<AuditPage />, copy.audit)} />
          <Route path="collab" element={lazyRoute(<W3CollabPage />, copy.collab)} />
          <Route
            path="v9-control"
            element={lazyRoute(<V9ControlCenterPage />, copy.advancedControls)}
          />
          <Route
            path="replays/:slug"
            element={lazyRoute(<RoomReplayPage inConsole />, copy.replay)}
          />
          <Route
            path="packs"
            element={
              isW4GalleryEnabled() || isW4PacksEnabled() ? (
                lazyRoute(<W4PacksPage />, copy.packs)
              ) : (
                <Navigate to="../overview" replace />
              )
            }
          />
          <Route
            path="marketplace"
            element={
              isW5MarketplaceEnabled() ? (
                lazyRoute(<W5MarketplacePage />, copy.marketplace)
              ) : (
                <Navigate to="../overview" replace />
              )
            }
          />

          {/* Legacy route redirects */}
          <Route path="hub" element={<Navigate to="../overview" replace />} />
          <Route path="design-system" element={<Navigate to="../overview" replace />} />
          <Route path="directory" element={<Navigate to="../agents?tab=directory" replace />} />
          <Route path="runtime" element={<Navigate to="../agents?tab=runtime" replace />} />
          <Route path="commercial" element={<Navigate to="../billing" replace />} />
          <Route path="onboarding-v2" element={<Navigate to="../onboarding" replace />} />
        </Route>

        <Route path="*" element={<Navigate to="overview" replace />} />
      </Routes>
    </>
  );
}
