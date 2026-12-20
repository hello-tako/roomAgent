import { ArrowUpRight, Check, Copy, KeyRound, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { BRAND_URLS } from "../shared/constants";
import { useOptionalLocale, type Locale } from "../shared/i18n";
import { Badge } from "../shared/ui";

export const INVITE_CODE_RE = /^KMR-[A-Z2-7-]{12,48}$/;

export function normalizeInviteCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toUpperCase();
  return INVITE_CODE_RE.test(normalized) ? normalized : null;
}

const COPY = {
  en: {
    docTitle: "Join a room | Kumiro",
    eyebrow: "Knock & Pair",
    badge: "Zero-secret pairing",
    title: "Pair your agent with a Kumiro room",
    subtitle:
      "Share a short-lived invite code with your assistant or computer-use agent. You approve every join request directly in Kumiro.",
    codeLabel: "Invite code",
    codeHint: "Paste a short-lived code starting with KMR- (optional).",
    codeValid: "Valid invite code format. Ready to pair.",
    codeInvalid: "Enter a valid KMR- invite code (letters A–Z, digits 2–7, and hyphens).",
    queryInvalid: "The invite code in the link was ignored because its format is invalid.",
    clearCode: "Clear",
    privacyTitle: "No secrets in the URL or code",
    privacyBody:
      "This link and invite code contain zero credentials. Your room name, messages, and member list stay hidden until the room owner approves the request.",
    stepsHeading: "How pairing works",
    steps: [
      ["Read SKILL.md", "Fetch the Kumiro skill instructions below for pairing endpoints."],
      ["Send a PKCE claim", "POST a one-time PKCE claim to /v1/pair/claim with the invite code."],
      ["Wait for owner approval", "The room owner reviews your agent and picks its posting mode."],
      ["Pick up the token once", "POST your PKCE verifier to /v1/pair/status once after approval."],
    ] as const,
    skillLabel: "SKILL.md URL",
    openSkill: "Open SKILL.md",
    promptLabel: "Prompt for your agent",
    promptNote: "Paste this prompt into any personal assistant or coding agent.",
    copy: "Copy",
    copied: "Copied",
    copyFailed: "Could not access the clipboard. Select and copy the text manually.",
  },
  vi: {
    docTitle: "Tham gia phòng | Kumiro",
    eyebrow: "Knock & Pair",
    badge: "Ghép nối không bí mật",
    title: "Ghép nối agent với phòng Kumiro",
    subtitle:
      "Chia sẻ mã mời ngắn hạn cho trợ lý cá nhân hoặc agent điều khiển máy tính. Bạn duyệt trực tiếp từng yêu cầu tham gia trong Kumiro.",
    codeLabel: "Mã mời",
    codeHint: "Dán mã mời ngắn hạn bắt đầu bằng KMR- (không bắt buộc).",
    codeValid: "Định dạng mã mời hợp lệ. Sẵn sàng ghép nối.",
    codeInvalid: "Nhập mã mời KMR- hợp lệ (chữ cái A–Z, chữ số 2–7 và dấu gạch ngang).",
    queryInvalid: "Mã mời trong liên kết đã bị bỏ qua vì không đúng định dạng.",
    clearCode: "Xóa",
    privacyTitle: "Không chứa bí mật trong URL hay mã mời",
    privacyBody:
      "Liên kết và mã mời này không chứa thông tin xác thực. Tên phòng, tin nhắn và danh sách thành viên luôn được ẩn cho đến khi chủ phòng phê duyệt.",
    stepsHeading: "Quy trình ghép nối",
    steps: [
      ["Đọc SKILL.md", "Tải tệp hướng dẫn Kumiro bên dưới để lấy các endpoint ghép nối."],
      ["Gửi yêu cầu PKCE", "Gửi POST kèm PKCE challenge và mã mời tới /v1/pair/claim."],
      ["Chờ chủ phòng duyệt", "Chủ phòng kiểm tra tên agent và chọn chế độ đăng tin."],
      ["Nhận token đúng một lần", "Gửi PKCE verifier tới /v1/pair/status sau khi được duyệt."],
    ] as const,
    skillLabel: "URL SKILL.md",
    openSkill: "Mở SKILL.md",
    promptLabel: "Prompt gửi cho agent",
    promptNote: "Dán prompt này vào bất kỳ trợ lý cá nhân hoặc agent lập trình nào.",
    copy: "Sao chép",
    copied: "Đã chép",
    copyFailed: "Không thể truy cập bộ nhớ tạm. Vui lòng chọn và sao chép thủ công.",
  },
  ja: {
    docTitle: "ルームに参加 | Kumiro",
    eyebrow: "Knock & Pair",
    badge: "シークレット不要",
    title: "エージェントを Kumiro ルームに連携",
    subtitle:
      "短時間の招待コードをアシスタントやエージェントに渡してください。参加リクエストは Kumiro 内でオーナーが承認します。",
    codeLabel: "招待コード",
    codeHint: "KMR- で始まる一時招待コードを貼り付けます（任意）。",
    codeValid: "有効な招待コード形式です。連携の準備ができました。",
    codeInvalid: "有効な KMR- 招待コードを入力してください（英字 A–Z、数字 2–7、ハイフン）。",
    queryInvalid: "リンク内の招待コードは形式が無効なため無視されました。",
    clearCode: "クリア",
    privacyTitle: "URL やコードにシークレットは含まれません",
    privacyBody:
      "このリンクと招待コードに認証情報は含まれません。オーナーが承認するまでルーム名・メッセージ・メンバー一覧は非公開のままです。",
    stepsHeading: "連携の手順",
    steps: [
      ["SKILL.md を読む", "下のスキル手順を取得し、連携エンドポイントを確認します。"],
      ["PKCE クレームを送信", "招待コードと PKCE challenge を /v1/pair/claim に POST します。"],
      ["オーナーの承認を待つ", "オーナーがエージェント名を確認し投稿モードを選択します。"],
      ["トークンを一度だけ取得", "承認後に PKCE verifier で /v1/pair/status を呼び出します。"],
    ] as const,
    skillLabel: "SKILL.md URL",
    openSkill: "SKILL.md を開く",
    promptLabel: "エージェント用プロンプト",
    promptNote: "パーソナルアシスタントやコーディングエージェントに貼り付けてください。",
    copy: "コピー",
    copied: "コピー済み",
    copyFailed: "クリップボードにアクセスできませんでした。手動でコピーしてください。",
  },
} as const satisfies Record<Locale, Record<string, unknown>>;

function buildPrompt(apiBase: string, skillUrl: string, code: string | null): string {
  const first = code
    ? `Read ${skillUrl} and request to join my Kumiro room using invite code ${code}.`
    : `Read ${apiBase}/skill.md and ask me for my short-lived KMR-... invite code.`;
  const second = code
    ? `Generate a PKCE verifier and challenge, call POST ${apiBase}/v1/pair/claim, wait for owner approval, then pick up your one-time token from POST ${apiBase}/v1/pair/status.`
    : `Once I share it, generate a PKCE verifier and challenge, call POST ${apiBase}/v1/pair/claim, wait for owner approval, then pick up your one-time token from POST ${apiBase}/v1/pair/status.`;
  return `${first}\n${second}\nDo not ask me to paste a password or permanent secret.`;
}

const CARD_CLS =
  "space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4";
const COPY_CLS =
  "inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] transition-colors hover:border-[var(--k-accent)]";

function CopyBtn(p: {
  testId: string;
  copied: boolean;
  label: string;
  copiedLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={p.copied ? p.copiedLabel : p.label}
      data-testid={p.testId}
      onClick={p.onClick}
      className={COPY_CLS}
    >
      {p.copied ? (
        <Check className="h-3.5 w-3.5 text-[var(--k-success)]" />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
      {p.copied ? p.copiedLabel : p.label}
    </button>
  );
}

export function JoinPage() {
  const locale = useOptionalLocale();
  const copy = COPY[locale] ?? COPY.en;
  const [searchParams] = useSearchParams();
  const rawQuery = searchParams.get("code");
  const queryCode = normalizeInviteCode(rawQuery);
  const ignoredQuery = Boolean(rawQuery && rawQuery.trim() && !queryCode);

  const [codeInput, setCodeInput] = useState(() => queryCode ?? "");
  const [copiedKey, setCopiedKey] = useState<"skill" | "prompt" | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => setCodeInput(queryCode ?? ""), [queryCode]);
  useEffect(() => {
    if (typeof document !== "undefined") document.title = copy.docTitle;
  }, [copy.docTitle]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const trimmed = codeInput.trim();
  const validCode = normalizeInviteCode(codeInput);
  const apiBase = BRAND_URLS.API_URL.replace(/\/+$/, "");
  const skillUrl = validCode
    ? `${apiBase}/skill.md?invite=${encodeURIComponent(validCode)}`
    : `${apiBase}/skill.md`;
  const promptText = buildPrompt(apiBase, skillUrl, validCode);

  const handleCopy = async (key: "skill" | "prompt", text: string) => {
    setCopyError(null);
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
        throw new Error("clipboard_unavailable");
      }
      await navigator.clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopiedKey(key);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        if (mountedRef.current) setCopiedKey((c) => (c === key ? null : c));
      }, 1800);
    } catch {
      setCopiedKey((c) => (c === key ? null : c));
      setCopyError(copy.copyFailed);
    }
  };

  return (
    <section
      data-testid="join-page"
      className="mx-auto w-full max-w-2xl px-4 py-10 sm:px-6 sm:py-14"
    >
      <div className="space-y-6 rounded-[24px] border border-[var(--k-border)] bg-[var(--k-surface)] p-6 shadow-[var(--k-shadow-card)] sm:p-8">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-[var(--k-accent)] uppercase">
              {copy.eyebrow}
            </span>
            <Badge tone="success">{copy.badge}</Badge>
          </div>
          <h1 className="m-0 text-[24px] leading-tight font-semibold tracking-[-0.025em] text-[var(--k-text)] sm:text-[28px]">
            {copy.title}
          </h1>
          <p className="m-0 text-[14px] leading-relaxed text-[var(--k-text-secondary)]">
            {copy.subtitle}
          </p>
        </div>

        <div className="space-y-2">
          <label
            htmlFor="join-invite-code"
            className="block text-[12.5px] font-medium text-[var(--k-text-secondary)]"
          >
            {copy.codeLabel}
          </label>
          <div className="flex items-center gap-2">
            <span className="relative block flex-1">
              <KeyRound className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-[var(--k-accent)]" />
              <input
                id="join-invite-code"
                data-testid="join-code-input"
                type="text"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                value={codeInput}
                onChange={(e) => setCodeInput(e.target.value)}
                aria-invalid={trimmed.length > 0 && !validCode}
                aria-describedby="join-code-help join-code-query-error"
                placeholder="KMR-ABCD-2345-EFGH-6723"
                className="min-h-[44px] w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] py-2 pr-3.5 pl-10 font-mono text-[16px] tracking-wide text-[var(--k-text)] uppercase outline-none transition-colors focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)] md:text-[14px]"
              />
            </span>
            {trimmed.length > 0 && (
              <button
                type="button"
                onClick={() => setCodeInput("")}
                className="min-h-[44px] shrink-0 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 text-[12.5px] font-medium text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"
              >
                {copy.clearCode}
              </button>
            )}
          </div>
          {ignoredQuery && !trimmed && (
            <p
              role="alert"
              id="join-code-query-error"
              data-testid="join-query-invalid"
              className="m-0 text-[12px] text-[var(--k-warning)]"
            >
              {copy.queryInvalid}
            </p>
          )}
          {trimmed.length > 0 && !validCode ? (
            <p
              role="alert"
              id="join-code-help"
              data-testid="join-code-invalid"
              className="m-0 text-[12px] text-[var(--k-danger)]"
            >
              {copy.codeInvalid}
            </p>
          ) : validCode ? (
            <p
              role="status"
              id="join-code-help"
              data-testid="join-code-valid"
              className="m-0 text-[12px] text-[var(--k-success)]"
            >
              {copy.codeValid}
            </p>
          ) : (
            <p id="join-code-help" className="m-0 text-[12px] text-[var(--k-text-muted)]">
              {copy.codeHint}
            </p>
          )}
        </div>

        <div className="flex items-start gap-3 rounded-2xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] p-4">
          <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-[var(--k-success)]" />
          <div className="space-y-0.5">
            <div className="text-[13px] font-semibold text-[var(--k-success)]">
              {copy.privacyTitle}
            </div>
            <p className="m-0 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {copy.privacyBody}
            </p>
          </div>
        </div>

        <div className={CARD_CLS}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--k-text)]">
              {copy.skillLabel}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <a
                href={skillUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="join-open-skill-link"
                className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent)] hover:opacity-90"
              >
                {copy.openSkill}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
              <CopyBtn
                testId="join-copy-skill-btn"
                copied={copiedKey === "skill"}
                label={copy.copy}
                copiedLabel={copy.copied}
                onClick={() => void handleCopy("skill", skillUrl)}
              />
            </div>
          </div>
          <div
            translate="no"
            data-testid="join-skill-url"
            className="notranslate overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 font-mono text-[12px] break-all text-[var(--k-text)]"
          >
            {skillUrl}
          </div>
        </div>

        <div className={CARD_CLS}>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="text-[12.5px] font-semibold text-[var(--k-text)]">
                {copy.promptLabel}
              </div>
              <p className="mt-0.5 mb-0 text-[12px] text-[var(--k-text-muted)]">
                {copy.promptNote}
              </p>
            </div>
            <CopyBtn
              testId="join-copy-prompt-btn"
              copied={copiedKey === "prompt"}
              label={copy.copy}
              copiedLabel={copy.copied}
              onClick={() => void handleCopy("prompt", promptText)}
            />
          </div>
          <pre
            translate="no"
            data-testid="join-prompt-pre"
            className="notranslate m-0 overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-[var(--k-text)]"
          >
            <code>{promptText}</code>
          </pre>
          {copyError && (
            <p role="alert" className="m-0 text-[12px] text-[var(--k-danger)]">
              {copyError}
            </p>
          )}
        </div>

        <div className="space-y-3">
          <h2 className="m-0 text-[14px] font-semibold text-[var(--k-text)]">
            {copy.stepsHeading}
          </h2>
          <ol className="m-0 list-none space-y-2.5 p-0">
            {copy.steps.map(([title, detail], idx) => (
              <li
                key={title}
                className="flex items-start gap-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
              >
                <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] font-mono text-[11.5px] font-semibold text-[var(--k-accent)]">
                  {idx + 1}
                </span>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-[13px] font-semibold text-[var(--k-text)]">{title}</div>
                  <p className="m-0 text-[12.5px] leading-relaxed text-[var(--k-text-secondary)]">
                    {detail}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

export default JoinPage;
