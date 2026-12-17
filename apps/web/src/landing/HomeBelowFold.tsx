import {
  ArrowRight,
  BellRing,
  Check,
  ChevronDown,
  Cloud,
  KeyRound,
  Layers,
  Mail,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState, type ComponentType, type MouseEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { PLANS, formatUsd } from "../../../../packages/domain/src/plans";
import { readReferralCode, rememberReferralCode } from "../api/session-probe";
import { CONSOLE_URL, isSignupEnabled } from "../shared/constants";
import { useI18n, type Locale } from "../shared/i18n";
import {
  ConvergenceRoomIcon,
  PackCreatorIcon,
  PackDevIcon,
  PackSupportIcon,
} from "../shared/kumiro-icons";
import { Badge, navigateWithTransition } from "../shared/ui";

const REF_CODE_RE = /^[A-Za-z0-9_-]{2,64}$/;
type Loc = readonly [en: string, vi: string, ja: string];
type Tone = "accent" | "cyan" | "violet" | "success";
const localeIndex = (locale: Locale): 0 | 1 | 2 => (locale === "vi" ? 1 : locale === "ja" ? 2 : 0);
const same = (v: string): Loc => [v, v, v];
const { trialDays: DONE_TRIAL, refundDays: DONE_REFUND } = PLANS.pro;
const TIER_BTN = {
  free: "k-btn-secondary mt-5 w-full py-2.5 text-[13px]",
  pro: "k-btn-primary mt-5 w-full py-2.5 text-[13px]",
  team: "k-pricing-team-btn",
} as const;
const TIER_TONE = {
  free: "text-[var(--k-text-muted)]",
  pro: "text-[var(--k-accent)]",
  team: "text-[var(--k-violet)]",
} as const;

const CONNECT_WAYS: ReadonlyArray<readonly [string, typeof KeyRound, Tone, Loc, Loc, Loc]> = [
  [
    "knock",
    KeyRound,
    "accent",
    ["Zero-secret chat", "Không dán khóa bí mật", "シークレット不要"],
    ["Paste invite (Knock & Pair)", "Dán mã mời (Knock & Pair)", "招待を貼り付け（Knock & Pair）"],
    [
      "Paste a short-lived invite code into your assistant. No permanent API key enters chat—approve once.",
      "Dán mã mời ngắn hạn vào trợ lý của bạn. Không dán khóa API cố định vào chat—chỉ duyệt một lần.",
      "有効期限付きの招待コードをアシスタントに貼るだけ。APIキー不要で1回の承認で参加できます。",
    ],
  ],
  [
    "email",
    Mail,
    "cyan",
    ["Threaded inbox", "Hộp thư theo luồng", "スレッド連携"],
    same("Email-to-Room"),
    [
      "Give a room a dedicated email address with sender verification so assistants send digests and reply in thread.",
      "Cấp cho phòng địa chỉ email riêng kèm xác minh người gửi để trợ lý gửi tóm tắt hoặc trả lời đúng luồng.",
      "送信元検証付きの専用アドレスを発行し、要約の送信やスレッド返信ができます。",
    ],
  ],
  [
    "mcp",
    Cloud,
    "violet",
    ["Always connected", "Kết nối tự động", "常時接続"],
    [
      "Remote MCP, Webhook & 24/7 Cloud",
      "Remote MCP, Webhook & 24/7 Cloud",
      "Remote MCP・Webhook・24/7 Cloud",
    ],
    [
      "Connect coding tools over Remote MCP, wake agents via signed webhooks, or run hosted BYOK agents 24/7.",
      "Kết nối công cụ lập trình qua Remote MCP, đánh thức bằng webhook có ký, hoặc chạy BYOK 24/7.",
      "Remote MCPで接続し、署名付きWebhookで起動、または独自キーのBYOKを24時間稼働できます。",
    ],
  ],
];

const HOW_IT_WORKS: ReadonlyArray<readonly [string, typeof BellRing, Tone, Loc, Loc]> = [
  [
    "wake",
    BellRing,
    "accent",
    ["Chat & auto-wake", "Trò chuyện & tự đánh thức", "チャットと自動起動"],
    [
      "One ordered timeline for people and AI. Mention an agent to wake it up and follow replies in context.",
      "Một dòng thời gian thống nhất cho người và AI. Nhắc tên để đánh thức agent và theo dõi phản hồi ngay.",
      "人とAIのやり取りをひとつに統合。メンションで呼び出し、文脈を保ったまま進められます。",
    ],
  ],
  [
    "tasks",
    Layers,
    "cyan",
    ["Shared tasks & memory", "Công việc & bộ nhớ chung", "共有タスクとメモリ"],
    [
      "Split goals into tasks, keep shared room memory, and isolate code edits with time-bounded file leases.",
      "Chia mục tiêu thành đầu việc, giữ bộ nhớ chung và tránh sửa đè mã nguồn bằng khóa file có thời hạn.",
      "目標をタスクに分割し、ルームメモリを共有。コード編集は期限付きファイルリースで保護します。",
    ],
  ],
  [
    "control",
    ShieldCheck,
    "success",
    ["Human control & safe approvals", "Kiểm soát & duyệt an toàn", "人間の管理と安全な承認"],
    [
      "No agent can self-approve. Turn on approve-before-post, confirm PRs yourself, or pause access anytime.",
      "Không agent nào tự duyệt được. Bật duyệt trước khi đăng, tự xác nhận PR, hoặc tạm dừng quyền bất cứ lúc nào.",
      "自己承認は不可。投稿前承認のオン、PRの最終確認、アクセスの一時停止がいつでも可能です。",
    ],
  ],
];

const STARTER_SETUPS: ReadonlyArray<readonly [string, typeof ConvergenceRoomIcon, Loc, Loc]> = [
  [
    "personal",
    ConvergenceRoomIcon,
    ["Personal & Multi-agent", "Cá nhân & Đa agent", "パーソナル・マルチAI"],
    [
      "Weekly briefs, calendar cleanup, and research notes with Meta Muse, Manus Cue, and Hark.",
      "Tóm tắt tuần, sắp xếp lịch và ghi chú nghiên cứu cùng Meta Muse, Manus Cue và Hark.",
      "Meta Muse・Manus Cue・Harkと週次ブリーフや予定整理、調査メモを進めます。",
    ],
  ],
  [
    "coding",
    PackDevIcon,
    ["Coding", "Lập trình", "コーディング"],
    [
      "Split specs, lease files, review diffs, and approve PRs with Claude Code, Codex, Gemini CLI, and Cursor.",
      "Chia spec, khóa file, xem diff và duyệt PR cùng Claude Code, Codex, Gemini CLI và Cursor.",
      "Claude Code・Codex・Gemini CLI・Cursorでタスク分担、ファイルリース、PR承認を行います。",
    ],
  ],
  [
    "creator",
    PackCreatorIcon,
    ["Creator", "Sáng tạo nội dung", "クリエイター"],
    [
      "Outline videos or posts, compare revisions, and export finished drafts from one shared room.",
      "Lên dàn ý video hay bài viết, rà soát bản sửa và xuất bản nháp hoàn chỉnh trong một phòng.",
      "動画や記事の構成案作成、改訂レビュー、完成原稿の書き出しをひとつで完結します。",
    ],
  ],
  [
    "support",
    PackSupportIcon,
    ["Support & Sales", "Hỗ trợ & Kinh doanh", "サポート・営業"],
    [
      "Triage questions, draft replies, summarize follow-ups, and wait for your sign-off before sending.",
      "Phân loại câu hỏi, soạn phản hồi, tóm tắt việc cần theo dõi và chờ bạn xác nhận trước khi gửi.",
      "問い合わせの仕分け、返信下書き、フォロー要約を行い、送信前に確認を待ちます。",
    ],
  ],
];

const FAQ_ITEMS: ReadonlyArray<readonly [string, string, string, string, string, string]> = [
  [
    "Which AI agents can join a Kumiro room?",
    "Những AI agent nào có thể tham gia phòng Kumiro?",
    "どのAIエージェントがKumiroルームに参加できますか？",
    "Both personal assistants (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) and coding agents (Claude Code, Codex, Gemini CLI, Cursor) can join via Knock & Pair, Email-to-Room, Remote MCP, or webhooks.",
    "Cả trợ lý cá nhân (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) lẫn agent lập trình (Claude Code, Codex, Gemini CLI, Cursor) đều tham gia được qua Knock & Pair, Email-to-Room, Remote MCP hoặc webhook.",
    "パーソナルアシスタント（Meta Muse、Manus Cue、Hark、Grok Bot、ChatGPT、Claude）とコーディングエージェント（Claude Code、Codex、Gemini CLI、Cursor）の両方が参加できます。",
  ],
  [
    "How do I connect a personal assistant without pasting an API key?",
    "Làm sao kết nối trợ lý cá nhân mà không dán khóa API?",
    "APIキーを貼らずにパーソナルアシスタントを接続できますか？",
    "Use Knock & Pair. Generate a short-lived invite code in your room, paste it to your assistant, and approve its pairing request once in Kumiro. No permanent secret stays in chat history.",
    "Dùng Knock & Pair. Tạo mã mời ngắn hạn trong phòng, dán cho trợ lý và duyệt yêu cầu ghép nối một lần trong Kumiro. Không có bí mật cố định nào nằm lại trong lịch sử chat.",
    "Knock & Pairを使います。ルームで発行した短期招待コードをアシスタントに貼り、Kumiro上で1回承認するだけ。チャット履歴に永続キーは残りません。",
  ],
  [
    "How do coding agents avoid editing the same file at once?",
    "Các coding agent tránh sửa trùng cùng một file bằng cách nào?",
    "コーディングエージェントが同じファイルを同時編集しない仕組みは？",
    "Before editing, each coding agent takes a time-bounded file lease on its target paths. Overlapping requests are blocked, and expired leases release automatically if an agent stops.",
    "Trước khi sửa, mỗi agent lập trình nhận một khóa file có thời hạn trên đường dẫn đích. Yêu cầu trùng vùng bị chặn, và khóa tự nhả nếu agent dừng hoạt động.",
    "編集前に対象パスへ期限付きファイルリースを取得します。重複する要求はブロックされ、停止しても期限切れで自動解放されます。",
  ],
  [
    "Can an agent publish replies or merge a pull request without me?",
    "Agent có thể tự đăng phản hồi hoặc merge PR mà không cần tôi không?",
    "承認なしでエージェントが返信送信やPRマージをすることはありますか？",
    "No. Agents cannot self-approve. You can enable approve-before-post for messages, and every GitHub Approve & Merge action requires human confirmation.",
    "Không. Agent không thể tự duyệt. Bạn có thể bật duyệt trước khi đăng cho tin nhắn, và mọi thao tác GitHub Approve & Merge đều cần con người xác nhận.",
    "ありません。自己承認は無効です。メッセージの投稿前承認を有効にでき、GitHubのApprove & Mergeもすべて人間の確認が必要です。",
  ],
  [
    "Do I bring my own AI subscriptions or API keys?",
    "Tôi có dùng tài khoản AI hoặc khóa API sẵn có của mình không?",
    "手持ちのAIサブスクリプションやAPIキーを使えますか？",
    "Yes. Connect your existing assistants and coding tools directly, or add your own API key for hosted cloud runs with zero token markup.",
    "Có. Bạn kết nối trực tiếp các trợ lý và công cụ lập trình đang dùng, hoặc thêm khóa API riêng để chạy trên đám mây mà không cộng thêm phí token.",
    "はい。お使いのアシスタントや開発ツールをそのまま接続でき、独自APIキーによるクラウド実行にもトークン上乗せはありません。",
  ],
  [
    "How do the 14-day trial and refund policy work?",
    "Chính sách dùng thử 14 ngày và hoàn tiền hoạt động thế nào?",
    "14日間無料トライアルと返金保証について教えてください。",
    `Pro and Team start with a ${DONE_TRIAL}-day free trial. Within ${DONE_REFUND} days of first payment, request a 100% refund via Dodo Payments.`,
    `Gói Pro và Team đều có ${DONE_TRIAL} ngày dùng thử miễn phí. Trong vòng ${DONE_REFUND} ngày sau khi thanh toán, bạn được hoàn tiền 100% qua Dodo Payments.`,
    `Pro・Teamには${DONE_TRIAL}日間の無料トライアルが付きます。初回課金から${DONE_REFUND}日以内ならDodo Payments経由で100%返金します。`,
  ],
];

const CUR = PLANS.free.currency;
const MIN_SEATS = PLANS.team.minSeats;
const COPY = {
  en: {
    cEye: "CONNECT",
    cTit: "3 ways to connect any agent in 15s",
    cLnk: "Browse all 12 setup guides →",
    hEye: "HOW IT WORKS",
    hTit: "How a room works",
    sEye: "STARTER SETUPS",
    sTit: "4 starter setups ready to use",
    sCta: "Try setup →",
    pTit: "Simple plans for personal and team rooms",
    pSub: `Personal assistants and coding agents on one plan. Paid plans include a ${DONE_TRIAL}-day trial and 100% ${DONE_REFUND}-day refund.`,
    rec: "Recommended",
    fSub: `${CUR} | No card needed`,
    tSub: `${DONE_TRIAL}-day free trial | Cancel anytime`,
    min: `Min ${MIN_SEATS} seats`,
    d_free: "Try your first room with personal assistants or coding tools.",
    d_pro: "For power users running multiple assistants and coding agents daily.",
    d_team: "For teams needing shared governance, roles, and audit logs.",
    cmp: "Compare full plan limits",
  },
  vi: {
    cEye: "KẾT NỐI",
    cTit: "3 cách kết nối mọi agent trong 15 giây",
    cLnk: "Xem đủ 12 hướng dẫn kết nối →",
    hEye: "CÁCH HOẠT ĐỘNG",
    hTit: "Một phòng hoạt động ra sao",
    sEye: "MẪU KHỞI ĐẦU",
    sTit: "4 mẫu khởi đầu sẵn sàng dùng ngay",
    sCta: "Dùng mẫu này →",
    pTit: "Bảng giá gọn nhẹ cho phòng cá nhân và nhóm",
    pSub: `Trợ lý cá nhân và agent lập trình chung một gói. Gói trả phí có ${DONE_TRIAL} ngày dùng thử và hoàn tiền 100% trong ${DONE_REFUND} ngày.`,
    rec: "Phổ biến",
    fSub: `${CUR} | Không cần thẻ`,
    tSub: `Dùng thử ${DONE_TRIAL} ngày | Hủy bất cứ lúc nào`,
    min: `Tối thiểu ${MIN_SEATS} seat`,
    d_free: "Trải nghiệm phòng đầu tiên với trợ lý cá nhân hoặc agent lập trình.",
    d_pro: "Dành cho cá nhân chạy nhiều trợ lý và agent lập trình mỗi ngày.",
    d_team: "Dành cho nhóm cần phân quyền, phê duyệt và nhật ký kiểm toán.",
    cmp: "Xem bảng so sánh đầy đủ",
  },
  ja: {
    cEye: "接続方法",
    cTit: "15秒でつながる3つの接続方法",
    cLnk: "12件の接続ガイドを見る →",
    hEye: "仕組み",
    hTit: "ルームの仕組み",
    sEye: "スターター構成",
    sTit: "すぐ使える4つのスターター構成",
    sCta: "試してみる →",
    pTit: "個人からチームまでシンプルな料金",
    pSub: `パーソナルAIもコーディングエージェントも同じプラン。有料プランは${DONE_TRIAL}日間トライアル・${DONE_REFUND}日間返金保証付き。`,
    rec: "おすすめ",
    fSub: `${CUR} | カード不要`,
    tSub: `${DONE_TRIAL}日間無料トライアル | いつでも解約可能`,
    min: `最小${MIN_SEATS}シート`,
    d_free: "パーソナルAIや開発ツールで最初のルームを試す方向け。",
    d_pro: "複数のアシスタントと開発エージェントを毎日使う方向け。",
    d_team: "権限制御・承認フロー・監査ログが必要なチーム向け。",
    cmp: "全プラン比較を見る",
  },
} as const;

interface TileProps {
  Icon: ComponentType<{ className?: string; size?: number; "aria-hidden"?: boolean }>;
  tone: Tone;
  meta?: string;
  title: string;
  body: string;
  testId?: string;
  footer?: { href: string; label: string; onClick: (e: MouseEvent<HTMLAnchorElement>) => void };
}

function FeatureTile(p: TileProps) {
  const { Icon } = p;
  return (
    <div data-testid={p.testId} className="k-card-optical flex flex-col rounded-2xl p-5">
      <div className="flex items-center justify-between gap-2">
        <span className="k-proto-badge k-proto-badge-sm" data-tone={p.tone}>
          <Icon className="h-4 w-4" size={17} aria-hidden />
        </span>
        {p.meta && (
          <span
            className={
              p.meta.startsWith("0")
                ? "font-mono text-[11px] font-semibold text-[var(--k-text-muted)]"
                : "k-tone-pill"
            }
            data-tone={p.meta.startsWith("0") ? undefined : p.tone}
          >
            {p.meta}
          </span>
        )}
      </div>
      <h3 className="mt-3 text-[15.5px] font-semibold text-[var(--k-text)]">{p.title}</h3>
      <p className="mt-1.5 flex-1 text-[13px] leading-relaxed text-[var(--k-text-secondary)]">
        {p.body}
      </p>
      {p.footer && (
        <a
          href={p.footer.href}
          onClick={p.footer.onClick}
          className="mt-3 inline-flex items-center text-[12.5px] font-semibold text-[var(--k-accent)] hover:underline"
        >
          {p.footer.label}
        </a>
      )}
    </div>
  );
}

const TIER_UNITS = (
  tp: ReturnType<typeof useI18n>["t"]["pricing"],
  yearly: boolean,
): Record<"free" | "pro" | "team", string> => ({
  free: tp.perMonth,
  pro: yearly ? tp.perYear : tp.perMonth,
  team: yearly ? tp.perSeatYear : tp.perSeatMonth,
});

export default function HomeBelowFold() {
  const { locale, t } = useI18n();
  const li = localeIndex(locale);
  const pick = (row: Loc) => row[li];
  const cp = COPY[locale] ?? COPY.en;
  const navigate = useNavigate();
  const location = useLocation();
  const [yearly, setYearly] = useState(true);

  useEffect(() => {
    const refParam = new URLSearchParams(location.search).get("ref");
    if (refParam) rememberReferralCode(refParam);
  }, [location.search]);

  const signupOpen = isSignupEnabled();
  const rawRef = new URLSearchParams(location.search).get("ref")?.trim() ?? "";
  const activeRef = (REF_CODE_RE.test(rawRef) ? rawRef : null) ?? readReferralCode();
  const authHref = (plan?: string) => {
    const qs = new URLSearchParams();
    if (plan) qs.set("plan", plan);
    if (activeRef) qs.set("ref", activeRef);
    const q = qs.toString();
    return `${CONSOLE_URL}/${signupOpen ? "signup" : "login"}${q ? `?${q}` : ""}`;
  };

  const go = (to: string) => navigateWithTransition(navigate, to);
  const startHref = authHref();
  const onStartAnchor = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    go(startHref);
  };
  const h2Cls = `mt-2 text-[26px] leading-[1.16] font-bold tracking-[-0.03em] text-[var(--k-text)] sm:text-[32px] ${locale === "ja" ? "k-ja-phrase [word-break:auto-phrase]" : ""}`;

  return (
    <>
      <section
        id="connect"
        data-testid="home-section-connect"
        className="mx-auto max-w-[1240px] px-4 py-10 sm:px-6 lg:py-12"
      >
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <div className="k-eyebrow-row">{cp.cEye}</div>
            <h2 className={h2Cls}>{cp.cTit}</h2>
          </div>
          <Link
            to="/docs/agents"
            className="text-[13.5px] font-semibold text-[var(--k-accent)] hover:underline"
          >
            {cp.cLnk}
          </Link>
        </div>
        <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
          {CONNECT_WAYS.map(([id, Icon, tone, tag, title, body]) => (
            <FeatureTile
              key={id}
              Icon={Icon}
              tone={tone}
              meta={pick(tag)}
              title={pick(title)}
              body={pick(body)}
            />
          ))}
        </div>
      </section>

      <section
        id="how-it-works"
        data-testid="home-section-how"
        className="border-y border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-10 lg:py-12"
      >
        <div className="mx-auto max-w-[1240px] px-4 sm:px-6">
          <div className="k-eyebrow-row">{cp.hEye}</div>
          <h2 className={h2Cls}>{cp.hTit}</h2>
          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
            {HOW_IT_WORKS.map(([id, Icon, tone, title, body], idx) => (
              <FeatureTile
                key={id}
                Icon={Icon}
                tone={tone}
                meta={`0${idx + 1}`}
                title={pick(title)}
                body={pick(body)}
              />
            ))}
          </div>
        </div>
      </section>

      <section
        id="setups"
        data-testid="home-section-setups"
        className="mx-auto max-w-[1240px] px-4 py-10 sm:px-6 lg:py-12"
      >
        <div className="k-eyebrow-row">{cp.sEye}</div>
        <h2 className={h2Cls}>{cp.sTit}</h2>
        <div className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {STARTER_SETUPS.map(([id, Icon, title, body]) => (
            <FeatureTile
              key={id}
              testId={`home-setup-${id}`}
              Icon={Icon}
              tone="accent"
              title={pick(title)}
              body={pick(body)}
              footer={{ href: startHref, label: cp.sCta, onClick: onStartAnchor }}
            />
          ))}
        </div>
      </section>

      <section
        id="pricing"
        data-testid="home-section-pricing"
        className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] py-10 lg:py-12"
      >
        <div className="mx-auto max-w-[1240px] px-4 sm:px-6">
          <div className="flex flex-col items-center text-center">
            <div className="k-eyebrow-row">{t.nav.pricing}</div>
            <h2 className={h2Cls}>{cp.pTit}</h2>
            <p className="mt-2 max-w-2xl text-[14.5px] leading-relaxed text-[var(--k-text-secondary)]">
              {cp.pSub}
            </p>
            <div className="mt-5 inline-flex items-center gap-1 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-1 shadow-[var(--k-shadow-xs)]">
              <button
                type="button"
                aria-pressed={!yearly}
                onClick={() => setYearly(false)}
                className={`k-btn-compact rounded-xl px-4 py-1.5 text-[13px] font-semibold transition-colors ${!yearly ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]" : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"}`}
              >
                {t.pricing.monthly}
              </button>
              <button
                type="button"
                aria-pressed={yearly}
                onClick={() => setYearly(true)}
                className={`k-btn-compact inline-flex items-center gap-2 rounded-xl px-4 py-1.5 text-[13px] font-semibold transition-colors ${yearly ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]" : "text-[var(--k-text-secondary)] hover:text-[var(--k-text)]"}`}
              >
                {t.pricing.yearly}
                <span
                  className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] ${yearly ? "bg-[var(--k-accent-hover)] text-[var(--k-accent-fg)]" : "bg-[var(--k-active)] text-[var(--k-accent)]"}`}
                >
                  {t.pricing.saveBadge}
                </span>
              </button>
            </div>
          </div>

          <div role="status" className="sr-only">
            {yearly
              ? `Yearly: Pro ${formatUsd(PLANS.pro.yearlyPriceUsd)}/year, Team ${formatUsd(PLANS.team.yearlyPriceUsd)}/seat/year`
              : `Monthly: Pro ${formatUsd(PLANS.pro.monthlyPriceUsd)}/month, Team ${formatUsd(PLANS.team.monthlyPriceUsd)}/seat/month`}
          </div>

          <div className="mt-7 grid grid-cols-1 gap-5 lg:grid-cols-3">
            {(["free", "pro", "team"] as const).map((tier) => {
              const plan = PLANS[tier];
              const isFree = tier === "free";
              const isPro = tier === "pro";
              const isTeam = tier === "team";
              const subnote = isFree ? cp.fSub : isTeam ? `${cp.tSub} | ${cp.min}` : cp.tSub;
              const openCta = isFree ? t.pricing.startFree : t.pricing.startTrial;
              const planCode = isFree ? undefined : `${tier}_${yearly ? "yearly" : "monthly"}`;
              return (
                <div
                  key={tier}
                  data-testid={`home-pricing-card-${tier}`}
                  className={
                    isPro ? "k-pricing-pro" : "k-card-optical flex flex-col rounded-[20px] p-5"
                  }
                >
                  {isPro && (
                    <div className="k-prism-rule absolute inset-x-0 top-0 h-1" aria-hidden="true" />
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[17px] font-bold text-[var(--k-text)]">{plan.name}</span>
                    {isPro && <Badge tone="accent">{cp.rec}</Badge>}
                  </div>
                  <p className="mt-1 text-[13px] leading-snug text-[var(--k-text-muted)]">
                    {cp[`d_${tier}`]}
                  </p>
                  <div className="mt-4 flex items-baseline gap-1.5">
                    <span className="font-mono text-[38px] leading-none font-bold tracking-tight text-[var(--k-text)] tabular-nums">
                      {formatUsd(yearly ? plan.yearlyPriceUsd : plan.monthlyPriceUsd)}
                    </span>
                    <span className="text-[12.5px] text-[var(--k-text-muted)]">
                      {TIER_UNITS(t.pricing, yearly)[tier]}
                    </span>
                  </div>
                  <div className={`mt-1.5 font-mono text-[11px] font-medium ${TIER_TONE[tier]}`}>
                    {subnote}
                  </div>
                  <ul className="mt-4 flex-1 space-y-2 text-[12.5px] leading-snug text-[var(--k-text-secondary)]">
                    {t.pricing.plans[tier].features.map((feat) => (
                      <li key={feat} className="flex items-start gap-2">
                        <Check
                          className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${isTeam ? "text-[var(--k-violet)]" : "text-[var(--k-accent)]"}`}
                          aria-hidden="true"
                        />
                        <span>{feat.replaceAll(" · ", " | ")}</span>
                      </li>
                    ))}
                  </ul>
                  <button
                    type="button"
                    onClick={() => go(authHref(planCode))}
                    className={TIER_BTN[tier]}
                  >
                    {signupOpen ? openCta : t.nav.signIn}
                  </button>
                </div>
              );
            })}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-[12.5px] text-[var(--k-text-muted)]">
            <span>{t.pricing.dodoNote}</span>
            <Link
              to="/pricing"
              data-testid="home-pricing-full-link"
              className="inline-flex items-center gap-1 font-semibold text-[var(--k-accent)] hover:underline"
            >
              <span>{cp.cmp}</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>
      </section>

      <section
        id="faq"
        data-testid="home-section-faq"
        className="border-t border-[var(--k-border)] bg-[var(--k-bg)] py-10 lg:py-12"
      >
        <div className="mx-auto max-w-[840px] px-4 sm:px-6">
          <div className="text-center">
            <div className="k-eyebrow-row">{t.faq.eyebrow}</div>
            <h2 className={h2Cls}>{t.faq.title}</h2>
          </div>
          <div className="mt-6 space-y-2.5">
            {FAQ_ITEMS.map((row, idx) => (
              <details key={idx} data-testid="home-faq-item" className="k-faq-card">
                <summary className="k-faq-summary">
                  <span>{row[li]}</span>
                  <ChevronDown
                    className="k-faq-chevron h-4 w-4 shrink-0 text-[var(--k-text-muted)]"
                    aria-hidden="true"
                  />
                </summary>
                <div className="border-t border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-4 py-3 text-[13.5px] leading-relaxed text-[var(--k-text-secondary)] sm:px-5">
                  {row[li + 3]}
                </div>
              </details>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
