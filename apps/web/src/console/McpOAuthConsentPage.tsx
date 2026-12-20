import { AlertTriangle, CheckCircle2, KeyRound, Link2, Loader2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  allItems,
  ApiError,
  hydrateSessionFromCookie,
  listEmployees,
  readCsrfCookie,
} from "../api/kumiro";
import { apiHref } from "../api/origin";
import { inspectApiErrorResponse } from "../api/errors";
import {
  getStoredSession,
  notifyTotpRequired,
  notifyUnauthorized,
  subscribeSession,
  type StoredSession,
} from "../api/session";
import { KumiroWordmark } from "../shared/brand";
import { CONSOLE_URL } from "../shared/constants";
import { useOptionalLocale, type Locale } from "../shared/i18n";
import { ConvergenceRoomIcon, ProtocolMcpIcon, ZeroTrustHitlIcon } from "../shared/kumiro-icons";
import { Badge } from "../shared/ui";

type TargetRoomInfo = {
  id: string;
  org_id: string;
  name: string;
};

type ClientLookupState =
  | { status: "loading" }
  | {
      status: "verified";
      clientName: string;
      oneClickEnabled: boolean;
      targetRoom: TargetRoomInfo | null;
    }
  | { status: "invalid"; message: string };

type DeviceGrantInfo = {
  client_id: string;
  client_name: string;
  scopes: string[];
  target_room_id: string | null;
  target_room_name: string | null;
  expires_at: string;
};

type DeviceLookupState =
  | { status: "idle" }
  | { status: "loading"; code: string }
  | { status: "ready"; code: string; info: DeviceGrantInfo }
  | {
      status: "error";
      code: string;
      message: "featureDisabled" | "invalidInfo" | "networkLookup" | "invalidCode" | "lookupFailed";
      http?: number;
    };

const DEVICE_COPY = {
  en: {
    title: "Authorize MCP Device",
    subtitle: "Enter the code displayed by your CLI or headless agent.",
    pageTitle: "Authorize MCP device | Kumiro",
    badge: "Device Grant",
    userCode: "User Code",
    placeholder: "ABCD-1234",
    lookup: "Look up",
    checking: "Checking...",
    lookupStatus: "Looking up device request…",
    client: "Client",
    verified: "Verified",
    targetRoom: "Target room",
    autoJoin: "Auto-join",
    scopes: "Requested Scopes",
    noScopes: "No scopes requested",
    loadingEmployees: "Loading AI employees…",
    noEmployees: "No AI employees found in this workspace yet.",
    createAgent: "Create an agent",
    enterExisting: "first, or enter an existing employee ID below.",
    employee: "AI Employee",
    manual: "Enter ID manually",
    employeeId: "Employee ID",
    loadFailed: "Could not load workspace agents. Enter an employee ID manually.",
    retry: "Retry",
    expires: "Expires",
    deny: "Deny",
    allow: "Allow",
    authorizing: "Authorizing...",
    redirecting: "Redirecting to sign in...",
    checkingSession: "Checking session...",
    enterCode: "Enter the device code shown by your client.",
    verifyBeforeApprove: "Look up and verify the device code before approving.",
    selectEmployee: "Select an AI employee or enter an employee ID.",
    authorized: "Device authorized.",
    denied: "Device request denied.",
    networkLookup: "Network error while verifying device code.",
    networkApprove: "Network error while approving device.",
    featureDisabled: "Device authorization is unavailable in this workspace.",
    invalidInfo: "The device response was invalid.",
    invalidCode: "This device code is invalid or expired.",
    lookupFailed: "Unable to verify the device code.",
    submitFailed: "Unable to process the device request.",
    chooseAgent: "Select an agent",
    unexpectedResponse: "Unexpected response from server.",
  },
  vi: {
    title: "Cấp quyền thiết bị MCP",
    subtitle: "Nhập mã hiển thị trong CLI hoặc agent không giao diện.",
    pageTitle: "Cấp quyền thiết bị MCP | Kumiro",
    badge: "Cấp quyền thiết bị",
    userCode: "Mã người dùng",
    placeholder: "ABCD-1234",
    lookup: "Kiểm tra",
    checking: "Đang kiểm tra...",
    lookupStatus: "Đang kiểm tra yêu cầu thiết bị…",
    client: "Ứng dụng",
    verified: "Đã xác minh",
    targetRoom: "Phòng đích",
    autoJoin: "Tự tham gia",
    scopes: "Quyền yêu cầu",
    noScopes: "Không yêu cầu quyền nào",
    loadingEmployees: "Đang tải agent AI…",
    noEmployees: "Chưa có agent AI trong workspace này.",
    createAgent: "Tạo agent",
    enterExisting: "trước, hoặc nhập ID nhân viên bên dưới.",
    employee: "Nhân viên AI",
    manual: "Nhập ID thủ công",
    employeeId: "ID nhân viên",
    loadFailed: "Không thể tải agent. Nhập ID nhân viên thủ công.",
    retry: "Thử lại",
    expires: "Hết hạn",
    deny: "Từ chối",
    allow: "Cho phép",
    authorizing: "Đang cấp quyền...",
    redirecting: "Đang chuyển tới đăng nhập...",
    checkingSession: "Đang kiểm tra phiên...",
    enterCode: "Nhập mã thiết bị hiển thị trong ứng dụng của bạn.",
    verifyBeforeApprove: "Kiểm tra và xác minh mã thiết bị trước khi cấp quyền.",
    selectEmployee: "Chọn agent AI hoặc nhập ID nhân viên.",
    authorized: "Đã cấp quyền thiết bị.",
    denied: "Đã từ chối yêu cầu thiết bị.",
    networkLookup: "Lỗi mạng khi xác minh mã thiết bị.",
    networkApprove: "Lỗi mạng khi cấp quyền thiết bị.",
    featureDisabled: "Tính năng cấp quyền thiết bị chưa khả dụng trong workspace này.",
    invalidInfo: "Phản hồi thiết bị không hợp lệ.",
    invalidCode: "Mã thiết bị không hợp lệ hoặc đã hết hạn.",
    lookupFailed: "Không thể xác minh mã thiết bị.",
    submitFailed: "Không thể xử lý yêu cầu của thiết bị.",
    chooseAgent: "Chọn agent",
    unexpectedResponse: "Phản hồi bất ngờ từ máy chủ.",
  },
  ja: {
    title: "MCP デバイスを認可",
    subtitle: "CLI またはヘッドレスエージェントに表示されたコードを入力します。",
    pageTitle: "MCP デバイスを認可 | Kumiro",
    badge: "デバイス認可",
    userCode: "ユーザーコード",
    placeholder: "ABCD-1234",
    lookup: "確認",
    checking: "確認中...",
    lookupStatus: "デバイス要求を確認しています…",
    client: "クライアント",
    verified: "確認済み",
    targetRoom: "対象ルーム",
    autoJoin: "自動参加",
    scopes: "要求された権限",
    noScopes: "要求された権限はありません",
    loadingEmployees: "AI エージェントを読み込んでいます…",
    noEmployees: "このワークスペースに AI エージェントはまだありません。",
    createAgent: "エージェントを作成",
    enterExisting: "するか、下に既存の従業員 ID を入力してください。",
    employee: "AI エージェント",
    manual: "ID を手動入力",
    employeeId: "従業員 ID",
    loadFailed: "エージェントを読み込めません。ID を手動入力してください。",
    retry: "再試行",
    expires: "有効期限",
    deny: "拒否",
    allow: "許可",
    authorizing: "認可中...",
    redirecting: "サインインへ移動しています...",
    checkingSession: "セッションを確認しています...",
    enterCode: "クライアントに表示されたデバイスコードを入力してください。",
    verifyBeforeApprove: "許可する前にデバイスコードを確認してください。",
    selectEmployee: "AI エージェントを選択するか、従業員 ID を入力してください。",
    authorized: "デバイスを認可しました。",
    denied: "デバイス要求を拒否しました。",
    networkLookup: "デバイスコードの確認中にネットワークエラーが発生しました。",
    networkApprove: "デバイスの認可中にネットワークエラーが発生しました。",
    featureDisabled: "このワークスペースではデバイス認可を利用できません。",
    invalidInfo: "デバイスの応答が無効です。",
    invalidCode: "デバイスコードが無効または期限切れです。",
    lookupFailed: "デバイスコードを確認できませんでした。",
    submitFailed: "デバイスの要求を処理できませんでした。",
    chooseAgent: "エージェントを選択",
    unexpectedResponse: "サーバーから予期しない応答がありました。",
  },
} as const satisfies Record<Locale, Record<string, string>>;

async function readJsonSafely<T>(res: Response): Promise<T | null> {
  try {
    const text = await res.text();
    if (!text.trim()) return null;
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function useHydratedConsoleSession(): {
  session: StoredSession | null;
  authChecked: boolean;
  startedSignedIn: boolean;
} {
  const [session, setSession] = useState<StoredSession | null>(() => getStoredSession());
  const [startedSignedIn] = useState(() => session !== null);
  const [authChecked, setAuthChecked] = useState(() => session !== null);

  useEffect(() => {
    const unsub = subscribeSession(() => {
      const next = getStoredSession();
      setSession(next);
      if (next) setAuthChecked(true);
    });
    const stored = getStoredSession();
    if (stored) {
      setSession(stored);
      setAuthChecked(true);
      return unsub;
    }
    let active = true;
    void hydrateSessionFromCookie()
      .then((hydrated) => {
        if (!active) return;
        setSession(hydrated);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
      })
      .finally(() => {
        if (active) setAuthChecked(true);
      });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  return { session, authChecked, startedSignedIn };
}

async function loadConsentEmployees(orgId: string, signal: AbortSignal) {
  const employees = await allItems((after) => listEmployees(orgId, after), signal);
  // Require explicit agent choice whenever multiple agents exist so the user never approves the wrong one.
  const selected = employees.length === 1 ? (employees[0]?.id ?? "") : "";
  return { employees, selected };
}

export function McpOAuthConsentPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const codeChallenge = params.get("code_challenge") ?? "";
  const codeChallengeMethod = params.get("code_challenge_method") ?? "";
  const state = params.get("state") ?? "";
  const roomId = params.get("room_id")?.trim() ?? "";
  const rawScope = params.get("scope") ?? "room.read room.message.send";
  const scopes = rawScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const [clientLookup, setClientLookup] = useState<ClientLookupState>({ status: "loading" });
  const [employeeId, setEmployeeId] = useState("");
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [listStatus, setListStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, retry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { session, authChecked, startedSignedIn } = useHydratedConsoleSession();
  const returnTarget = `${location.pathname}${location.search}`;

  useEffect(() => {
    if (authChecked && !session) {
      const reason = startedSignedIn ? "reason=expired&" : "";
      void navigate(`${CONSOLE_URL}/login?${reason}next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
    }
  }, [authChecked, session, startedSignedIn, navigate, returnTarget]);

  useEffect(() => {
    if (!session) return;
    if (!clientId || !redirectUri) {
      setClientLookup({
        status: "invalid",
        message: "Missing MCP client verification parameters.",
      });
      return;
    }
    let active = true;
    setClientLookup({ status: "loading" });
    const infoQuery =
      `client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}` +
      (roomId
        ? `&room_id=${encodeURIComponent(roomId)}&org_id=${encodeURIComponent(session.orgId)}`
        : "");
    const infoRequest = roomId
      ? fetch(apiHref(`/oauth/mcp/client-info?${infoQuery}`), {
          credentials: "include",
          headers: session.token ? { authorization: `Bearer ${session.token}` } : undefined,
        })
      : fetch(apiHref(`/oauth/mcp/client-info?${infoQuery}`));
    infoRequest
      .then(async (r) => {
        if (!r.ok) return null;
        return readJsonSafely<{
          client_name?: unknown;
          oneclick_connect_enabled?: unknown;
          target_room?: {
            id?: unknown;
            org_id?: unknown;
            name?: unknown;
          } | null;
        }>(r);
      })
      .then((data) => {
        if (!active) return;
        const verifiedName = typeof data?.client_name === "string" ? data.client_name.trim() : "";
        if (verifiedName) {
          const rawRoom = data?.target_room;
          const targetRoom: TargetRoomInfo | null =
            rawRoom &&
            typeof rawRoom === "object" &&
            typeof rawRoom.id === "string" &&
            typeof rawRoom.org_id === "string" &&
            typeof rawRoom.name === "string" &&
            rawRoom.name.trim().length > 0
              ? {
                  id: rawRoom.id,
                  org_id: rawRoom.org_id,
                  name: rawRoom.name.trim(),
                }
              : null;
          const oneClickEnabled = data?.oneclick_connect_enabled === true || targetRoom !== null;
          setClientLookup({
            status: "verified",
            clientName: verifiedName,
            oneClickEnabled,
            targetRoom,
          });
        } else {
          setClientLookup({
            status: "invalid",
            message: "Unable to verify MCP client identity with the server.",
          });
        }
      })
      .catch(() => {
        if (!active) return;
        setClientLookup({
          status: "invalid",
          message: "Network error while verifying MCP client identity.",
        });
      });
    return () => {
      active = false;
    };
  }, [session?.orgId, session?.token, clientId, redirectUri, roomId]);

  useEffect(() => {
    if (!session) return;
    const controller = new AbortController();
    const { signal } = controller;
    setEmployees([]);
    setEmployeeId("");
    setListStatus("loading");
    void loadConsentEmployees(session.orgId, signal)
      .then(({ employees, selected }) => {
        if (signal.aborted) return;
        setEmployees(employees);
        setEmployeeId(selected);
        setListStatus("ready");
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        if (err instanceof ApiError && err.status === 401 && err.code !== "TOTP_REQUIRED") {
          void navigate(
            `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
            { replace: true },
          );
          return;
        }
        setListStatus("failed");
      });
    return () => controller.abort();
  }, [session, navigate, returnTarget, attempt]);

  const oneClickEnabled = clientLookup.status === "verified" && clientLookup.oneClickEnabled;
  const targetRoom = clientLookup.status === "verified" ? clientLookup.targetRoom : null;

  useEffect(() => {
    if (oneClickEnabled && listStatus === "ready" && employees.length === 0 && !employeeId) {
      setEmployeeId("auto");
    }
  }, [oneClickEnabled, listStatus, employees.length, employeeId]);

  if (!session) {
    return (
      <div className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-12">
        <div
          aria-hidden="true"
          className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
        />
        <div className="relative z-10 flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-card)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
          <span>{authChecked ? "Redirecting to sign in..." : "Checking session..."}</span>
        </div>
      </div>
    );
  }

  async function submitDecision(decision: "approve" | "deny") {
    if (!session) {
      void navigate(`${CONSOLE_URL}/login?next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
      return;
    }
    if (clientLookup.status !== "verified") {
      setError("Client identity has not been verified by the server.");
      return;
    }
    if (decision === "approve" && !employeeId) {
      setError("Select an AI employee to bind this MCP client.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const csrfToken = readCsrfCookie();
      const res = await fetch(apiHref("/oauth/mcp/consent"), {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
          ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
        },
        body: JSON.stringify({
          decision,
          client_id: clientId,
          org_id: session.orgId,
          employee_id: employeeId,
          auto_create_employee: employeeId === "auto",
          ...(targetRoom ? { room_id: targetRoom.id } : {}),
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallengeMethod || "S256",
          ...(state ? { state } : {}),
          scope: rawScope,
          scopes,
        }),
      });
      if (res.status === 401) {
        void navigate(
          `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
          { replace: true },
        );
        return;
      }
      const json = await readJsonSafely<{
        redirect_url?: string;
        error_description?: string;
        error?: string | { message?: string; code?: string };
      }>(res);
      if (!res.ok || !json?.redirect_url) {
        const fallbackErr =
          typeof json?.error === "string"
            ? json.error
            : json?.error?.message ||
              json?.error?.code ||
              `Authorization request failed (HTTP ${res.status}).`;
        setError(json?.error_description || fallbackErr);
        return;
      }
      window.location.assign(json.redirect_url);
    } catch {
      setError("Network error while submitting authorization.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="k-mesh-bg relative flex min-h-screen flex-col items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-10">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />

      <div className="relative z-10 w-full max-w-[520px] space-y-5">
        <div className="flex items-center justify-between gap-3 px-1">
          <KumiroWordmark size={26} />
          <Badge tone="accent">PKCE S256</Badge>
        </div>

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-7">
            {/* Verified Client Header */}
            <div className="flex items-start gap-3.5">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                <ZeroTrustHitlIcon size={22} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                    Authorize MCP Client
                  </h1>
                  {clientLookup.status === "verified" && <Badge tone="success">Verified</Badge>}
                </div>
                <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)]">
                  {clientLookup.status === "loading" ? (
                    "Verifying MCP client..."
                  ) : clientLookup.status === "verified" ? (
                    <>
                      <strong className="font-semibold text-[var(--k-text)]">
                        {clientLookup.clientName}
                      </strong>{" "}
                      is requesting access to your Kumiro workspace over MCP OAuth 2.1 (PKCE S256).
                    </>
                  ) : (
                    <span className="text-[var(--k-danger)]">{clientLookup.message}</span>
                  )}
                </p>
              </div>
            </div>

            {targetRoom && (
              <div
                data-testid="oauth-target-room-callout"
                className="mt-5 flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 text-[12.5px]"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <ConvergenceRoomIcon size={17} className="text-[var(--k-accent)]" />
                  <span className="truncate font-medium text-[var(--k-text)]">
                    Auto-join room:{" "}
                    <strong
                      translate="no"
                      className="notranslate font-semibold text-[var(--k-accent)]"
                    >
                      #{targetRoom.name}
                    </strong>
                  </span>
                </div>
                <Badge tone="accent">1-Click Entry</Badge>
              </div>
            )}

            {/* Structured Permissions & Redirect Details */}
            <div className="mt-5 space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 text-[12.5px]">
              <div className="flex items-start gap-2.5">
                <Link2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--k-text-muted)]" />
                <div className="min-w-0 flex-1 break-all">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                    Redirect URI
                  </span>
                  <div
                    translate="no"
                    className="notranslate mt-0.5 font-mono text-[12px] text-[var(--k-text)]"
                  >
                    {redirectUri || "—"}
                  </div>
                </div>
              </div>

              <div className="border-t border-[var(--k-border)] pt-3">
                <div className="mb-2 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                  <ProtocolMcpIcon size={13} className="text-[var(--k-accent)]" />
                  <span>Requested Scopes</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {scopes.length > 0 ? (
                    scopes.map((s) => (
                      <Badge key={s} tone="accent">
                        <span translate="no" className="notranslate">
                          {s}
                        </span>
                      </Badge>
                    ))
                  ) : (
                    <span className="text-[var(--k-text-secondary)]">Invalid scope request</span>
                  )}
                </div>
              </div>
            </div>

            {/* Binding Selector */}
            <div className="mt-5">
              {listStatus === "loading" && (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[13px] text-[var(--k-text-secondary)]"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
                  Loading AI employees…
                </p>
              )}
              {listStatus === "failed" && (
                <p
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-3 text-[13px] text-[var(--k-danger)]"
                >
                  <span className="inline-flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    Could not load all AI employees.
                  </span>
                  <button
                    type="button"
                    className="shrink-0 font-semibold underline"
                    onClick={() => retry((n) => n + 1)}
                  >
                    Retry
                  </button>
                </p>
              )}
              {listStatus === "ready" && !employees.length && !oneClickEnabled && (
                <p
                  role="status"
                  className="rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3.5 py-3 text-[13px] text-[var(--k-warning)]"
                >
                  No AI employees found. Add an agent before authorizing this client.
                </p>
              )}
              {(employees.length > 0 || (listStatus === "ready" && oneClickEnabled)) && (
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  AI Employee
                  <select
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                    className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)]"
                  >
                    <option value="" disabled>
                      Select an agent
                    </option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id} translate="no" className="notranslate">
                        {emp.display_name} (
                        {emp.id.length > 14 ? `${emp.id.slice(0, 12)}…` : emp.id})
                      </option>
                    ))}
                    {oneClickEnabled && (
                      <option value="auto">
                        Auto-create dedicated AI Employee
                        {clientLookup.status === "verified" ? ` (${clientLookup.clientName})` : ""}
                      </option>
                    )}
                  </select>
                </label>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-4 sm:px-7">
            <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
              Zero-Trust OAuth 2.1
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={busy || clientLookup.status !== "verified"}
                onClick={() => void submitDecision("deny")}
                className="min-h-[42px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)] disabled:opacity-50"
              >
                Deny
              </button>
              <button
                type="button"
                disabled={busy || clientLookup.status !== "verified" || !employeeId}
                onClick={() => void submitDecision("approve")}
                className="min-h-[42px] rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
              >
                {busy ? "Authorizing..." : "Allow"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

const MANUAL_EMPLOYEE_OPTION = "__manual__";

export function McpDeviceApprovePage() {
  const locale = useOptionalLocale();
  const copy = DEVICE_COPY[locale] ?? DEVICE_COPY.en;
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const queryUserCode = params.get("user_code") ?? "";
  const initialUserCode = queryUserCode.trim().toUpperCase();
  const [userCode, setUserCode] = useState(queryUserCode);
  const [deviceLookup, setDeviceLookup] = useState<DeviceLookupState>({ status: "idle" });
  const lookupAbortRef = useRef<AbortController | null>(null);
  const [employees, setEmployees] = useState<Array<{ id: string; display_name: string }>>([]);
  const [listStatus, setListStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [attempt, retry] = useState(0);
  const [selectedOption, setSelectedOption] = useState("");
  const [manualEmployeeId, setManualEmployeeId] = useState("");
  const manualDirtyRef = useRef(false);
  const [status, setStatus] = useState<"approved" | "denied" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const { session, authChecked, startedSignedIn } = useHydratedConsoleSession();
  const sessionOrgId = session?.orgId ?? "";
  const authBearer = session ? session.token : "";
  const returnTarget = `${location.pathname}${location.search}`;

  useEffect(() => {
    if (typeof document !== "undefined") document.title = copy.pageTitle;
  }, [copy.pageTitle]);

  useEffect(() => {
    if (authChecked && !session) {
      const reason = startedSignedIn ? "reason=expired&" : "";
      void navigate(`${CONSOLE_URL}/login?${reason}next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
    }
  }, [authChecked, session, startedSignedIn, navigate, returnTarget]);

  const fetchDeviceInfo = useCallback(
    async (rawCode: string) => {
      const normalized = rawCode.trim().toUpperCase();
      lookupAbortRef.current?.abort();
      if (!sessionOrgId || !normalized) {
        setDeviceLookup({ status: "idle" });
        return;
      }
      const controller = new AbortController();
      lookupAbortRef.current = controller;
      setDeviceLookup({ status: "loading", code: normalized });
      try {
        const res = await fetch(
          apiHref(
            `/oauth/mcp/device/info?user_code=${encodeURIComponent(normalized)}&org_id=${encodeURIComponent(sessionOrgId)}`,
          ),
          {
            credentials: "include",
            headers: authBearer ? { authorization: `Bearer ${authBearer}` } : undefined,
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        const json = await readJsonSafely<
          Partial<DeviceGrantInfo> & {
            error_description?: string;
            code?: string;
            error?: string | { message?: string; code?: string };
          }
        >(res);
        if (controller.signal.aborted) return;
        const errorCode =
          json?.code ?? (typeof json?.error === "object" ? json.error?.code : undefined);
        if (res.status === 401) {
          if (errorCode === "TOTP_REQUIRED") {
            notifyTotpRequired();
            void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(returnTarget)}`, {
              replace: true,
            });
          } else {
            notifyUnauthorized();
            void navigate(
              `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
              { replace: true },
            );
          }
          return;
        }
        if (!res.ok) {
          inspectApiErrorResponse(res.status, json);
          setDeviceLookup({
            status: "error",
            code: normalized,
            message:
              errorCode === "FEATURE_DISABLED"
                ? "featureDisabled"
                : json?.error === "not_found"
                  ? "invalidCode"
                  : "lookupFailed",
            http: res.status,
          });
          return;
        }
        const clientId = typeof json?.client_id === "string" ? json.client_id.trim() : "";
        const clientName = typeof json?.client_name === "string" ? json.client_name.trim() : "";
        if (!clientId && !clientName) {
          setDeviceLookup({
            status: "error",
            code: normalized,
            message: "invalidInfo",
            http: res.status,
          });
          return;
        }
        const scopes = Array.isArray(json?.scopes)
          ? json.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : [];
        const targetRoomId =
          typeof json?.target_room_id === "string" && json.target_room_id.trim().length > 0
            ? json.target_room_id.trim()
            : null;
        const targetRoomName =
          typeof json?.target_room_name === "string" && json.target_room_name.trim().length > 0
            ? json.target_room_name.trim()
            : null;
        const expiresAt = typeof json?.expires_at === "string" ? json.expires_at : "";
        setDeviceLookup({
          status: "ready",
          code: normalized,
          info: {
            client_id: clientId,
            client_name: clientName || clientId,
            scopes,
            target_room_id: targetRoomId,
            target_room_name: targetRoomName,
            expires_at: expiresAt,
          },
        });
      } catch (err: unknown) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setDeviceLookup({
          status: "error",
          code: normalized,
          message: "networkLookup",
        });
      }
    },
    [sessionOrgId, authBearer, navigate, returnTarget],
  );

  useEffect(() => {
    setUserCode(queryUserCode);
    setError(null);
    setStatus(null);
  }, [queryUserCode]);

  useEffect(() => {
    if (sessionOrgId && initialUserCode) {
      void fetchDeviceInfo(initialUserCode);
    } else {
      setDeviceLookup({ status: "idle" });
    }
    return () => {
      lookupAbortRef.current?.abort();
    };
  }, [sessionOrgId, initialUserCode, fetchDeviceInfo]);

  useEffect(() => {
    if (!session?.orgId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setListStatus("loading");
    void allItems((after) => listEmployees(session.orgId, after), signal)
      .then((loaded) => {
        if (signal.aborted) return;
        const activeEmployees = loaded.filter((employee) => employee.status !== "suspended");
        setEmployees(activeEmployees);
        setSelectedOption((prev) => {
          if (manualDirtyRef.current || prev === MANUAL_EMPLOYEE_OPTION) {
            return MANUAL_EMPLOYEE_OPTION;
          }
          if (prev && activeEmployees.some((emp) => emp.id === prev)) {
            return prev;
          }
          return activeEmployees.length === 1 ? (activeEmployees[0]?.id ?? "") : "";
        });
        setListStatus("ready");
      })
      .catch((err: unknown) => {
        if (signal.aborted) return;
        if (err instanceof ApiError && err.status === 401 && err.code !== "TOTP_REQUIRED") {
          void navigate(
            `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
            { replace: true },
          );
          return;
        }
        setEmployees([]);
        setSelectedOption(MANUAL_EMPLOYEE_OPTION);
        setListStatus("failed");
      });
    return () => controller.abort();
  }, [session?.orgId, navigate, returnTarget, attempt]);

  if (!session) {
    return (
      <main className="k-mesh-bg relative flex min-h-screen items-center justify-center overflow-x-clip bg-[var(--k-bg)] px-4 py-12">
        <div
          aria-hidden="true"
          className="k-grid-bg pointer-events-none absolute inset-0 opacity-65"
        />
        <div className="relative z-10 flex items-center gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] px-6 py-5 text-[13.5px] text-[var(--k-text-secondary)] shadow-[var(--k-shadow-card)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
          <span>{authChecked ? copy.redirecting : copy.checkingSession}</span>
        </div>
      </main>
    );
  }

  const normalizedUserCode = userCode.trim().toUpperCase();
  const deviceInfo =
    deviceLookup.status === "ready" && deviceLookup.code === normalizedUserCode
      ? deviceLookup.info
      : null;
  const useManualInput =
    selectedOption === MANUAL_EMPLOYEE_OPTION ||
    (listStatus !== "loading" && employees.length === 0);
  const resolvedEmployeeId = (useManualInput ? manualEmployeeId : selectedOption).trim();

  async function submitDevice(decision: "approve" | "deny") {
    if (!session) {
      void navigate(`${CONSOLE_URL}/login?next=${encodeURIComponent(returnTarget)}`, {
        replace: true,
      });
      return;
    }
    if (!normalizedUserCode) {
      setError(copy.enterCode);
      return;
    }
    if (decision === "approve") {
      if (!deviceInfo) {
        setError(copy.verifyBeforeApprove);
        return;
      }
      if (!resolvedEmployeeId) {
        setError(copy.selectEmployee);
        return;
      }
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const csrfToken = readCsrfCookie();
      const res = await fetch(apiHref("/oauth/mcp/device/approve"), {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
          ...(csrfToken ? { "x-csrf-token": csrfToken } : {}),
        },
        body: JSON.stringify({
          user_code: normalizedUserCode,
          org_id: session.orgId,
          employee_id: resolvedEmployeeId,
          decision,
          room_id: deviceInfo?.target_room_id ?? undefined,
        }),
      });
      const json = await readJsonSafely<{
        status?: string;
        error_description?: string;
        code?: string;
        error?: string | { message?: string; code?: string };
      }>(res);
      const errorCode =
        json?.code ?? (typeof json?.error === "object" ? json.error?.code : undefined);
      if (res.status === 401) {
        if (errorCode === "TOTP_REQUIRED") {
          notifyTotpRequired();
          void navigate(`${CONSOLE_URL}/auth/totp?next=${encodeURIComponent(returnTarget)}`, {
            replace: true,
          });
        } else {
          notifyUnauthorized();
          void navigate(
            `${CONSOLE_URL}/login?reason=expired&next=${encodeURIComponent(returnTarget)}`,
            { replace: true },
          );
        }
        return;
      }
      if (!res.ok) {
        inspectApiErrorResponse(res.status, json);
        const message =
          errorCode === "FEATURE_DISABLED"
            ? copy.featureDisabled
            : json?.error === "invalid_grant"
              ? copy.invalidCode
              : copy.submitFailed;
        setError(`${message} (HTTP ${res.status})`);
        return;
      }
      if (json?.status !== (decision === "approve" ? "approved" : "denied")) {
        setError(`${copy.unexpectedResponse} (HTTP ${res.status})`);
        return;
      }
      setStatus(decision === "approve" ? "approved" : "denied");
    } catch {
      setError(copy.networkApprove);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="k-mesh-bg relative flex min-h-screen flex-col items-center justify-center bg-[var(--k-bg)] px-4 pt-16 pb-10">
      <div
        aria-hidden="true"
        className="k-grid-bg pointer-events-none absolute inset-0 opacity-70"
      />

      <div className="relative z-10 w-full max-w-[460px] space-y-5">
        <div className="flex items-center justify-between gap-3 px-1">
          <KumiroWordmark size={26} />
          <Badge tone="violet">{copy.badge}</Badge>
        </div>

        <div className="overflow-hidden rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]">
          <div
            aria-hidden="true"
            className="h-1 w-full bg-[linear-gradient(90deg,var(--k-accent),var(--k-cyan-prism),var(--k-violet))]"
          />

          <div className="p-6 sm:p-7">
            <div className="flex items-start gap-3.5">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
                <ZeroTrustHitlIcon size={22} />
              </span>
              <div>
                <h1 className="text-[20px] leading-tight font-semibold tracking-[-0.025em] text-[var(--k-text)]">
                  {copy.title}
                </h1>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
                  {copy.subtitle}
                </p>
              </div>
            </div>

            <div className="mt-5 space-y-3.5">
              <div className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                <label htmlFor="device-user-code">{copy.userCode}</label>
                <div className="mt-1.5 flex items-center gap-2">
                  <span className="relative block min-w-0 flex-1">
                    <KeyRound className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
                    <input
                      id="device-user-code"
                      disabled={busy}
                      value={userCode}
                      onChange={(e) => {
                        const next = e.target.value;
                        setUserCode(next);
                        const nextNorm = next.trim().toUpperCase();
                        if (deviceLookup.status !== "idle" && deviceLookup.code !== nextNorm) {
                          lookupAbortRef.current?.abort();
                          setDeviceLookup({ status: "idle" });
                        }
                        setStatus(null);
                        setError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !busy && normalizedUserCode) {
                          e.preventDefault();
                          void fetchDeviceInfo(userCode);
                        }
                      }}
                      placeholder={copy.placeholder}
                      className="min-h-[46px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3.5 pl-10 font-mono text-[16px] font-semibold tracking-wider text-[var(--k-text)] uppercase outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)] md:text-[14px]"
                    />
                  </span>
                  <button
                    type="button"
                    disabled={busy || !normalizedUserCode || deviceLookup.status === "loading"}
                    onClick={() => void fetchDeviceInfo(userCode)}
                    className="min-h-[46px] shrink-0 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-accent-border)] hover:text-[var(--k-accent)] disabled:opacity-50"
                  >
                    {deviceLookup.status === "loading" ? copy.checking : copy.lookup}
                  </button>
                </div>
              </div>

              {deviceLookup.status === "loading" && (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-text-secondary)]"
                >
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--k-accent)]" />
                  <span>{copy.lookupStatus}</span>
                </p>
              )}

              {deviceLookup.status === "error" && (
                <div
                  role="alert"
                  data-testid="device-info-error"
                  className="flex items-start gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>
                    {copy[deviceLookup.message]}
                    {deviceLookup.http && ` (HTTP ${deviceLookup.http})`}
                  </span>
                </div>
              )}

              {deviceInfo && (
                <div
                  data-testid="device-info-card"
                  className="space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5 text-[12.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--k-text-secondary)]">
                      {copy.client}:{" "}
                      <strong
                        translate="no"
                        className="notranslate wrap-anywhere font-semibold text-[var(--k-text)]"
                      >
                        {deviceInfo.client_name}
                      </strong>
                    </span>
                    <Badge tone="success">{copy.verified}</Badge>
                  </div>

                  {deviceInfo.target_room_id && (
                    <div
                      data-testid="device-target-room-callout"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-2.5 text-[12.5px]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <ConvergenceRoomIcon
                          size={16}
                          className="shrink-0 text-[var(--k-accent)]"
                        />
                        <span className="wrap-anywhere font-medium text-[var(--k-text)]">
                          {copy.targetRoom}:{" "}
                          <strong
                            translate="no"
                            className="notranslate font-semibold text-[var(--k-accent)]"
                          >
                            {deviceInfo.target_room_name
                              ? `#${deviceInfo.target_room_name}`
                              : deviceInfo.target_room_id}
                          </strong>
                        </span>
                      </div>
                      <Badge tone="accent">{copy.autoJoin}</Badge>
                    </div>
                  )}

                  {Number.isFinite(Date.parse(deviceInfo.expires_at)) && (
                    <div className="text-[var(--k-text-muted)]">
                      {copy.expires}:{" "}
                      <time dateTime={deviceInfo.expires_at}>
                        {new Date(deviceInfo.expires_at).toLocaleString(locale)}
                      </time>
                    </div>
                  )}

                  <div className="border-t border-[var(--k-border)] pt-2.5">
                    <div className="mb-1.5 flex items-center gap-1.5 font-mono text-[11px] uppercase tracking-wider text-[var(--k-text-muted)]">
                      <ProtocolMcpIcon size={13} className="text-[var(--k-accent)]" />
                      <span>{copy.scopes}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {deviceInfo.scopes.length > 0 ? (
                        deviceInfo.scopes.map((scope) => (
                          <Badge key={scope} tone="accent">
                            <span translate="no" className="notranslate">
                              {scope}
                            </span>
                          </Badge>
                        ))
                      ) : (
                        <span className="text-[var(--k-text-secondary)]">{copy.noScopes}</span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {listStatus === "loading" && employees.length === 0 && (
                <p
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3.5 py-3 text-[13px] text-[var(--k-text-secondary)]"
                >
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--k-accent)]" />
                  <span>{copy.loadingEmployees}</span>
                </p>
              )}

              {listStatus === "ready" && employees.length === 0 && (
                <p
                  role="status"
                  data-testid="device-no-employees-hint"
                  className="rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--k-warning)]"
                >
                  {copy.noEmployees}{" "}
                  <Link to={`${CONSOLE_URL}/agents`} className="font-semibold underline">
                    {copy.createAgent}
                  </Link>{" "}
                  {copy.enterExisting}
                </p>
              )}

              {employees.length > 0 && (
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  {copy.employee}
                  <select
                    aria-label={copy.employee}
                    value={selectedOption}
                    onChange={(e) => {
                      const next = e.target.value;
                      setSelectedOption(next);
                      manualDirtyRef.current = next === MANUAL_EMPLOYEE_OPTION;
                    }}
                    className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[16px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)] md:text-[13px]"
                  >
                    <option value="" disabled>
                      {copy.chooseAgent}
                    </option>
                    {employees.map((emp) => (
                      <option key={emp.id} value={emp.id} translate="no" className="notranslate">
                        {emp.display_name} ({emp.id})
                      </option>
                    ))}
                    <option value={MANUAL_EMPLOYEE_OPTION}>{copy.manual}</option>
                  </select>
                </label>
              )}

              {useManualInput && (
                <label className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]">
                  {copy.employeeId}
                  <input
                    value={manualEmployeeId}
                    onChange={(e) => {
                      manualDirtyRef.current = true;
                      setSelectedOption(MANUAL_EMPLOYEE_OPTION);
                      setManualEmployeeId(e.target.value);
                    }}
                    placeholder="emp_..."
                    className="mt-1.5 min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 font-mono text-[16px] text-[var(--k-text)] outline-none transition-colors focus:border-[var(--k-focus-ring)] focus:bg-[var(--k-surface)] md:text-[13px]"
                  />
                </label>
              )}

              {listStatus === "failed" && (
                <p
                  role="status"
                  className="flex items-center justify-between gap-2 text-[12px] text-[var(--k-text-muted)]"
                >
                  <span>{copy.loadFailed}</span>
                  <button
                    type="button"
                    onClick={() => retry((n) => n + 1)}
                    className="shrink-0 font-semibold text-[var(--k-accent)] underline"
                  >
                    {copy.retry}
                  </button>
                </p>
              )}
            </div>

            {error && (
              <div
                role="alert"
                className="mt-4 flex items-start gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-danger)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {status && (
              <div
                role="status"
                className="mt-4 flex items-center gap-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3.5 py-2.5 text-[12.5px] font-medium text-[var(--k-success)]"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{status === "approved" ? copy.authorized : copy.denied}</span>
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2.5 border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-6 py-4 sm:px-7">
            <button
              type="button"
              disabled={busy || !normalizedUserCode || status !== null}
              onClick={() => void submitDevice("deny")}
              className="min-h-[42px] rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-4 py-2 text-[13px] font-medium text-[var(--k-text-secondary)] transition-colors hover:border-[var(--k-danger-border)] hover:text-[var(--k-danger)] disabled:opacity-50"
            >
              {copy.deny}
            </button>
            <button
              type="button"
              disabled={busy || status !== null || deviceInfo === null || !resolvedEmployeeId}
              onClick={() => void submitDevice("approve")}
              className="min-h-[42px] rounded-xl bg-[var(--k-accent)] px-5 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              {busy ? copy.authorizing : copy.allow}
            </button>
          </div>
        </div>
      </div>
    </main>
  );
}
