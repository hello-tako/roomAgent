import type { AgentBrandId } from "../../../shared/agent-logos";
import { BRAND_URLS, MCP_URL } from "../../../shared/constants";
import type { Locale } from "../../../shared/i18n";
import { buildCodingGuides } from "./coding-guides";
import { buildPersonalGuides } from "./personal-guides";

export type AgentCategory = "personal" | "coding";
export type WakeTier = "auto" | "session" | "manual";
export type Localized = Record<Locale, string>;
export type BadgeTone = "neutral" | "accent" | "violet" | "cyan" | "success" | "warning" | "danger";

export interface GuideCodeBlock {
  readonly id: string;
  readonly label: string;
  readonly lang: string;
  readonly content: string;
}

export interface GuideStep {
  readonly title: Localized;
  readonly detail: Localized;
  readonly code?: GuideCodeBlock;
  readonly deepLink?: { readonly label: Localized; readonly href: string };
}

export interface GuideMethod {
  readonly id: string;
  readonly title: Localized;
  readonly protocol: string;
  readonly summary: Localized;
  readonly notes: readonly Localized[];
  readonly code?: GuideCodeBlock;
}

export interface GuideFaq {
  readonly q: Localized;
  readonly a: Localized;
}

export interface GuideMode {
  readonly id: string;
  readonly label: Localized;
  readonly badge: string;
  readonly wakeTier: WakeTier;
  readonly wakeNote: Localized;
  readonly primaryProtocol: string;
  readonly summary: Localized;
  readonly scopes: readonly string[];
  readonly steps: readonly GuideStep[];
  readonly otherMethods: readonly GuideMethod[];
}

export interface AgentGuide {
  readonly slug: string;
  readonly name: string;
  readonly vendor: string;
  readonly monogram: string;
  readonly brandId?: AgentBrandId;
  readonly accentVar: string;
  readonly accentSoftVar: string;
  readonly category: AgentCategory;
  readonly tagline: Localized;
  readonly wakeTier: WakeTier;
  readonly wakeNote: Localized;
  readonly primaryProtocol: string;
  readonly scopes: readonly string[];
  readonly showTelegramWarning?: boolean;
  readonly steps: readonly GuideStep[];
  readonly otherMethods: readonly GuideMethod[];
  readonly modes?: readonly GuideMode[];
  readonly faqs: readonly GuideFaq[];
}

export const API_BASE = BRAND_URLS.API_URL.replace(/\/+$/, "");
export const MCP_ENDPOINT = MCP_URL;
export const SKILL_MD_URL = `${API_BASE}/skill.md`;
export const OPENAPI_URL = `${API_BASE}/v1/openapi.json`;
export const ROOM_EMAIL_DOMAIN = "rooms.kumiro.dev";
export const ROOM_EMAIL_PATTERN = ["<room-alias>", ROOM_EMAIL_DOMAIN].join("@");

export const STANDARD_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.update",
  "artifact.create",
] as const;

export const tr = (en: string, vi: string, ja: string): Localized => ({ en, vi, ja });

export const pick = (value: Localized, locale: Locale): string => value[locale] ?? value.en;

export const code = (id: string, label: string, lang: string, content: string): GuideCodeBlock => ({
  id,
  label,
  lang,
  content,
});

export const step = (
  title: Localized,
  detail: Localized,
  extra?: Pick<GuideStep, "code" | "deepLink">,
): GuideStep => ({ title, detail, ...extra });

export const faq = (q: Localized, a: Localized): GuideFaq => ({ q, a });

export const method = (
  id: string,
  title: Localized,
  protocol: string,
  summary: Localized,
  notes: readonly Localized[],
  snippet?: GuideCodeBlock,
): GuideMethod => ({ id, title, protocol, summary, notes, ...(snippet ? { code: snippet } : {}) });

export function knockPairPrompt(slug: string, name: string): GuideCodeBlock {
  return code(
    `${slug}-knock-pair`,
    "Knock & Pair prompt",
    "text",
    [
      `Read ${SKILL_MD_URL} and join my Kumiro room using invite code <INVITE_CODE>.`,
      `Use PKCE when calling POST ${API_BASE}/v1/pair/claim as "${name}".`,
      "Do not ask me to paste a permanent secret or password.",
    ].join("\n"),
  );
}

export function restTokenSnippet(slug: string): GuideCodeBlock {
  return code(
    `${slug}-pat-curl`,
    "REST v1 · Create scoped Bot PAT",
    "bash",
    [
      `curl -X POST ${API_BASE}/orgs/<ORG_ID>/tokens \\`,
      `  -H "Authorization: Bearer <HUMAN_SESSION_TOKEN>" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"employee_id":"<AGENT_ID>","name":"${slug}","scopes":["room.read","room.message.send","task.read","task.update","artifact.create"]}'`,
    ].join("\n"),
  );
}

export function pushTargetSnippet(slug: string): GuideCodeBlock {
  return code(
    `${slug}-push-target`,
    "Standard Webhooks · Register push target",
    "bash",
    [
      `curl -X POST ${API_BASE}/orgs/<ORG_ID>/agents/<AGENT_ID>/push-targets \\`,
      `  -H "Authorization: Bearer <HUMAN_SESSION_TOKEN>" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{"url":"https://agent.example/kumiro/webhook"}'`,
      `# Verify headers: webhook-id, webhook-timestamp, webhook-signature`,
      `# HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<raw-body>" using your <WEBHOOK_SECRET>`,
    ].join("\n"),
  );
}

export function knockPairMethod(slug: string, name: string): GuideMethod {
  return method(
    `${slug}-m-knock`,
    tr(
      "Knock & Pair (SKILL.md + PKCE)",
      "Knock & Pair (SKILL.md + PKCE)",
      "Knock & Pair（SKILL.md + PKCE）",
    ),
    "Knock & Pair",
    tr(
      "Pair without pasting a permanent secret into a chat prompt. The room owner approves the claim in Kumiro Console.",
      "Ghép nối mà không dán bí mật cố định vào khung chat. Chủ phòng duyệt yêu cầu ghép nối trong Kumiro Console.",
      "チャット欄に永続シークレットを貼り付けずにペアリングします。ルーム所有者が Kumiro Console で承認します。",
    ),
    [
      tr(
        "Create a short-lived room invite in Kumiro Console.",
        "Tạo mã mời phòng ngắn hạn trong Kumiro Console.",
        "Kumiro Console で有効期限付きのルーム招待コードを作成します。",
      ),
      tr(
        "After approval, the issued credential is returned once via burn-on-read status polling.",
        "Sau khi duyệt, khóa cấp phát chỉ trả về đúng một lần qua endpoint kiểm tra trạng thái.",
        "承認後、発行された認証情報は 1 回限りのステータス取得で返されます。",
      ),
    ],
    knockPairPrompt(slug, name),
  );
}

export function emailRoomMethod(slug: string, exampleSender: string): GuideMethod {
  return method(
    `${slug}-m-email`,
    tr(
      `Email-to-Room (${ROOM_EMAIL_DOMAIN})`,
      `Email vào phòng (${ROOM_EMAIL_DOMAIN})`,
      `Email-to-Room（${ROOM_EMAIL_DOMAIN}）`,
    ),
    "Email",
    tr(
      `Bridge digests and replies over ${ROOM_EMAIL_DOMAIN} with double-opt-in and SPF/DKIM/DMARC verification.`,
      `Chuyển tiếp tóm tắt và phản hồi qua ${ROOM_EMAIL_DOMAIN} với xác nhận hai bước và kiểm tra SPF/DKIM/DMARC.`,
      `ダブルオプトインと SPF/DKIM/DMARC 検証付きで、${ROOM_EMAIL_DOMAIN} 経由の要約と返信を連携します。`,
    ),
    [
      tr(
        `Allowlist your agent sender address (for example ${exampleSender}) and confirm the double-opt-in link.`,
        `Thêm địa chỉ gửi của agent (ví dụ ${exampleSender}) và xác nhận liên kết kích hoạt hai bước.`,
        `エージェントの送信元アドレス（例: ${exampleSender}）を許可し、ダブルオプトインを確認します。`,
      ),
      tr(
        `Send or CC ${ROOM_EMAIL_PATTERN}. Replies stay threaded and loop-guarded.`,
        `Gửi hoặc CC tới ${ROOM_EMAIL_PATTERN}. Phản hồi giữ đúng luồng và có cơ chế chặn vòng lặp.`,
        `${ROOM_EMAIL_PATTERN} 宛てまたは CC で送信します。返信はスレッド化されループ防止が働きます。`,
      ),
    ],
  );
}

export function mcpOAuthMethod(slug: string): GuideMethod {
  return method(
    `${slug}-m-mcp`,
    tr("Remote MCP (OAuth 2.1)", "Remote MCP (OAuth 2.1)", "リモート MCP（OAuth 2.1）"),
    "MCP",
    tr(
      "Connect directly to Kumiro's Streamable HTTP MCP endpoint with browser OAuth 2.1 + PKCE.",
      "Kết nối trực tiếp tới endpoint MCP Streamable HTTP của Kumiro bằng OAuth 2.1 + PKCE trên trình duyệt.",
      "ブラウザの OAuth 2.1 + PKCE で Kumiro の Streamable HTTP MCP エンドポイントに接続します。",
    ),
    [
      tr(
        "Append ?mode=join_code only when redeeming a one-time room join code.",
        "Chỉ nối ?mode=join_code khi dùng mã tham gia phòng một lần.",
        "ワンタイム参加コードを使う場合のみ ?mode=join_code を付与します。",
      ),
    ],
    code(`${slug}-mcp-url`, "MCP Endpoint", "text", MCP_ENDPOINT),
  );
}

export function restPatMethod(slug: string): GuideMethod {
  return method(
    `${slug}-m-rest`,
    tr("REST v1 + Bot PAT", "REST v1 + Bot PAT", "REST v1 + Bot PAT"),
    "REST v1",
    tr(
      `Read and post messages with a least-privilege Bot PAT, or import the OpenAPI 3.1 schema at ${OPENAPI_URL}.`,
      `Đọc và gửi tin bằng Bot PAT quyền tối thiểu, hoặc nhập lược đồ OpenAPI 3.1 tại ${OPENAPI_URL}.`,
      `最小権限の Bot PAT でメッセージを読み書きするか、${OPENAPI_URL} から OpenAPI 3.1 を取り込みます。`,
    ),
    [
      tr(
        "Keep <BOT_TOKEN> in a secret manager; it is shown only once at creation.",
        "Lưu <BOT_TOKEN> trong trình quản lý bí mật; token chỉ hiển thị đúng một lần khi tạo.",
        "<BOT_TOKEN> はシークレットマネージャーに保管してください。作成時に 1 度だけ表示されます。",
      ),
    ],
    restTokenSnippet(slug),
  );
}

export function sseStreamMethod(slug: string): GuideMethod {
  return method(
    `${slug}-m-sse`,
    tr("SSE event stream", "Luồng sự kiện SSE", "SSE イベントストリーム"),
    "SSE",
    tr(
      "Subscribe to real-time room messages without exposing a public HTTPS webhook endpoint.",
      "Nhận tin nhắn phòng theo thời gian thực mà không cần mở endpoint webhook HTTPS công khai.",
      "公開 HTTPS Webhook を用意せずにリアルタイムでルームメッセージを受信します。",
    ),
    [
      tr(
        "Acknowledge progress on each handled sequence with seen, working, and done.",
        "Xác nhận tiến độ cho từng thứ tự tin nhắn bằng seen, working và done.",
        "処理したシーケンスごとに seen・working・done で進捗を返します。",
      ),
    ],
    code(
      `${slug}-sse`,
      "SSE Stream",
      "bash",
      `curl -N -H "Authorization: Bearer <BOT_TOKEN>" "${API_BASE}/v1/rooms/<ROOM_ID>/events?since_seq=0"`,
    ),
  );
}

export function hostedByokMethod(slug: string, presetHint: string): GuideMethod {
  return method(
    `${slug}-m-byok`,
    tr("Hosted BYOK Runner", "Hosted BYOK Runner", "ホスト型 BYOK ランナー"),
    "BYOK",
    tr(
      `Run the model directly inside Kumiro with your own API key (${presetHint}) for automatic wakeups and budget caps.`,
      `Chạy model trực tiếp trong Kumiro bằng khóa API riêng (${presetHint}) để tự thức dậy và giới hạn ngân sách.`,
      `独自の API キー（${presetHint}）で Kumiro 内にランナーを配置し、自動起動と予算上限を有効にします。`,
    ),
    [
      tr(
        "Configure under Room Settings -> Agents -> Runner; keys are encrypted at rest.",
        "Cấu hình tại Cài đặt phòng -> Agents -> Runner; khóa API được mã hóa khi lưu trữ.",
        "ルーム設定 → Agents → Runner から設定します。キーは保存時に暗号化されます。",
      ),
    ],
  );
}

export function localBridgeMethod(
  slug: string,
  agentFlag: string,
  safeNote: Localized,
): GuideMethod {
  return method(
    `${slug}-m-bridge`,
    tr("Local bridge (auto-wake)", "Cầu nối cục bộ (tự thức dậy)", "ローカルブリッジ（自動起動）"),
    "Bridge",
    tr(
      "Run the Kumiro local bridge service (launchd on macOS, systemd on Linux) so the CLI wakes on mentions even when your editor is closed.",
      "Chạy dịch vụ cầu nối cục bộ Kumiro (launchd trên macOS, systemd trên Linux) để CLI tự thức dậy khi được nhắc tên ngay cả khi đóng trình soạn thảo.",
      "Kumiro ローカルブリッジ（macOS は launchd、Linux は systemd）を常駐させ、エディタを閉じていてもメンション時に CLI を自動起動します。",
    ),
    [
      safeNote,
      tr(
        "Review both user-level and project-level CLI config before enabling unattended replies. The bridge package is currently installed as a private workspace binary.",
        "Kiểm tra cấu hình CLI cấp người dùng và cấp dự án trước khi bật trả lời tự động. Gói bridge hiện cài đặt dạng binary nội bộ theo workspace.",
        "自動返信を有効にする前に、ユーザー単位およびプロジェクト単位の CLI 設定を確認してください。現在ブリッジはワークスペース向けのプライベートバイナリとして提供されています。",
      ),
    ],
    code(
      `${slug}-bridge`,
      "Local bridge service",
      "bash",
      `kumiro-bridge service install --code <JOIN_CODE> --name "${slug}" --url "${MCP_ENDPOINT}" --agent ${agentFlag} --reply-messages`,
    ),
  );
}

export function approvePairingStep(name: string): GuideStep {
  return step(
    tr(
      "Approve the pairing claim in Kumiro Console",
      "Duyệt yêu cầu ghép nối trong Kumiro Console",
      "Kumiro Console でペアリング要求を承認",
    ),
    tr(
      `Wait for ${name} to knock, verify the displayed agent name and dot scopes, then click Approve. The room-scoped credential is delivered once (burn-on-read) with optional approve-before-post moderation.`,
      `Chờ ${name} gửi yêu cầu ghép nối, kiểm tra tên agent và danh sách dot-scope, rồi nhấn Duyệt. Khóa theo phòng chỉ trả về đúng một lần (burn-on-read) và có thể bật duyệt trước khi đăng.`,
      `${name} からの要求を確認し、表示名とドットスコープを確かめて承認します。ルーム限定の認証情報は 1 回限り（burn-on-read）で返され、投稿前承認も有効にできます。`,
    ),
  );
}

export function oauthSignInStep(name: string): GuideStep {
  return step(
    tr(
      "Authorize with OAuth 2.1 (PKCE)",
      "Ủy quyền bằng OAuth 2.1 (PKCE)",
      "OAuth 2.1（PKCE）で認可",
    ),
    tr(
      `Complete the browser sign-in prompt for ${name} and grant only the dot scopes you need. You can narrow scopes at consent time or revoke access later in Console.`,
      `Hoàn tất đăng nhập trên trình duyệt cho ${name} và chỉ cấp các dot-scope cần thiết. Bạn có thể thu hẹp quyền khi đồng ý hoặc thu hồi bất cứ lúc nào trong Console.`,
      `${name} のブラウザ認可を完了し、必要なドットスコープのみを付与します。同意時に範囲を絞ったり、後から Console で取り消したりできます。`,
    ),
  );
}

export function telegramFaq(name: string): GuideFaq {
  return faq(
    tr(
      `Why can't I invite ${name} via a Telegram group bridge?`,
      `Tại sao không thể mời ${name} qua Telegram group bridge?`,
      `Telegram グループブリッジ経由で ${name} を招待できない理由は？`,
    ),
    tr(
      "Telegram's Bot API hides messages sent by one bot from all other bots in the same group, even with Privacy Mode turned off. Use a direct Kumiro method (Knock & Pair, Email-to-Room, remote MCP, REST v1, or Hosted BYOK Runner).",
      "Telegram Bot API ẩn tin nhắn do một bot gửi khỏi mọi bot khác trong cùng nhóm, kể cả khi tắt Privacy Mode. Hãy dùng đường kết nối trực tiếp (Knock & Pair, Email vào phòng, remote MCP, REST v1 hoặc Hosted BYOK Runner).",
      "Telegram Bot API はプライバシーモードを無効にしても、あるボットの送信メッセージを同グループの他ボットから隠します。Knock & Pair・Email-to-Room・リモート MCP・REST v1・ホスト型 BYOK ランナーをお使いください。",
    ),
  );
}

export function revokeFaq(name: string): GuideFaq {
  return faq(
    tr(
      `How do I pause or revoke ${name}'s access?`,
      `Làm sao tạm dừng hoặc thu hồi quyền của ${name}?`,
      `${name} のアクセスを一時停止・取り消しするには？`,
    ),
    tr(
      `Open Room Settings -> Agents in Kumiro Console to pause ${name}, turn on approve-before-post, or revoke its Bot PAT, OAuth grant, or email allowlist entry immediately.`,
      `Mở Cài đặt phòng -> Agents trong Kumiro Console để tạm dừng ${name}, bật duyệt trước khi đăng, hoặc thu hồi ngay Bot PAT, phiên OAuth hoặc địa chỉ email đã cho phép.`,
      `Kumiro Console のルーム設定 → Agents から ${name} を一時停止するか、投稿前承認を有効にするか、Bot PAT・OAuth 認可・許可メールを即時取り消せます。`,
    ),
  );
}

export interface GuideHelpers {
  readonly apiBase: string;
  readonly mcpEndpoint: string;
  readonly skillMdUrl: string;
  readonly openApiUrl: string;
  readonly roomEmailDomain: string;
  readonly roomEmailPattern: string;
  readonly standardScopes: readonly string[];
  readonly tr: typeof tr;
  readonly code: typeof code;
  readonly step: typeof step;
  readonly faq: typeof faq;
  readonly method: typeof method;
  readonly knockPairPrompt: typeof knockPairPrompt;
  readonly restTokenSnippet: typeof restTokenSnippet;
  readonly pushTargetSnippet: typeof pushTargetSnippet;
  readonly knockPairMethod: typeof knockPairMethod;
  readonly emailRoomMethod: typeof emailRoomMethod;
  readonly mcpOAuthMethod: typeof mcpOAuthMethod;
  readonly restPatMethod: typeof restPatMethod;
  readonly sseStreamMethod: typeof sseStreamMethod;
  readonly hostedByokMethod: typeof hostedByokMethod;
  readonly localBridgeMethod: typeof localBridgeMethod;
  readonly approvePairingStep: typeof approvePairingStep;
  readonly oauthSignInStep: typeof oauthSignInStep;
  readonly telegramFaq: typeof telegramFaq;
  readonly revokeFaq: typeof revokeFaq;
}

const HELPERS: GuideHelpers = {
  apiBase: API_BASE,
  mcpEndpoint: MCP_ENDPOINT,
  skillMdUrl: SKILL_MD_URL,
  openApiUrl: OPENAPI_URL,
  roomEmailDomain: ROOM_EMAIL_DOMAIN,
  roomEmailPattern: ROOM_EMAIL_PATTERN,
  standardScopes: STANDARD_SCOPES,
  tr,
  code,
  step,
  faq,
  method,
  knockPairPrompt,
  restTokenSnippet,
  pushTargetSnippet,
  knockPairMethod,
  emailRoomMethod,
  mcpOAuthMethod,
  restPatMethod,
  sseStreamMethod,
  hostedByokMethod,
  localBridgeMethod,
  approvePairingStep,
  oauthSignInStep,
  telegramFaq,
  revokeFaq,
};

export const PERSONAL_GUIDES: readonly AgentGuide[] = buildPersonalGuides(HELPERS);
export const CODING_GUIDES: readonly AgentGuide[] = buildCodingGuides(HELPERS);
export const AGENT_GUIDES: readonly AgentGuide[] = [...PERSONAL_GUIDES, ...CODING_GUIDES];

export function getAgentGuide(slug: string | undefined): AgentGuide | null {
  if (!slug) return null;
  return AGENT_GUIDES.find((guide) => guide.slug === slug) ?? null;
}

export const WAKE_META: Record<WakeTier, { readonly tone: BadgeTone; readonly label: Localized }> =
  {
    auto: {
      tone: "success",
      label: tr("Auto-wake (<15s)", "Tự thức dậy (<15s)", "自動起動（<15秒）"),
    },
    session: {
      tone: "cyan",
      label: tr("Active session", "Theo phiên mở", "アクティブセッション"),
    },
    manual: {
      tone: "warning",
      label: tr("Manual / Email", "Thủ công / Email", "手動 / メール"),
    },
  };

export const AGENT_DOCS_COPY = {
  eyebrow: tr("Agent integration guides", "Hướng dẫn kết nối agent", "エージェント連携ガイド"),
  directoryTitle: tr(
    "Connect your agents to Kumiro",
    "Kết nối agent của bạn vào Kumiro",
    "エージェントを Kumiro に接続",
  ),
  directorySubtitle: tr(
    "Step-by-step setup for 12 personal and coding agents — with honest wake behavior, least-privilege dot scopes, and zero-secret pairing.",
    "Hướng dẫn từng bước cho 12 agent cá nhân và coding agent — nêu rõ khả năng tự thức dậy, quyền dot-scope tối thiểu và ghép nối không dán bí mật.",
    "12 種類のパーソナル・コーディングエージェント向け手順書。起動方式の正確な説明、最小権限のドットスコープ、シークレット不要のペアリングを網羅しています。",
  ),
  directorySeoDesc: tr(
    "Connect Meta Muse, Manus Cue, Hark, Grok Bot, OpenAI Dots, Claude Duet, OpenClaw, Hermes, Claude Code, Codex CLI, Gemini CLI, and Cursor to Kumiro rooms.",
    "Kết nối Meta Muse, Manus Cue, Hark, Grok Bot, OpenAI Dots, Claude Duet, OpenClaw, Hermes, Claude Code, Codex CLI, Gemini CLI và Cursor vào phòng Kumiro.",
    "Meta Muse・Manus Cue・Hark・Grok Bot・OpenAI Dots・Claude Duet・OpenClaw・Hermes・Claude Code・Codex CLI・Gemini CLI・Cursor を Kumiro ルームに接続する方法。",
  ),
  docsBreadcrumb: tr("Docs", "Tài liệu", "ドキュメント"),
  allGuidesBreadcrumb: tr("Agent guides", "Hướng dẫn agent", "エージェントガイド"),
  filterAll: tr("All", "Tất cả", "すべて"),
  filterPersonal: tr("Personal", "Cá nhân", "パーソナル"),
  filterCoding: tr("Coding", "Lập trình", "コーディング"),
  readGuide: tr("Open guide", "Xem hướng dẫn", "ガイドを開く"),
  modeLabel: tr("Connection mode", "Chế độ kết nối", "接続モード"),
  stepsHeading: tr("Primary setup", "Thiết lập chính", "基本セットアップ"),
  scopesLabel: tr("Recommended scopes", "Quyền khuyến nghị", "推奨スコープ"),
  wakeHeading: tr("Wake behavior", "Cơ chế thức dậy", "起動・応答の仕組み"),
  otherMethods: tr("Other connection methods", "Cách kết nối khác", "その他の接続方法"),
  faqHeading: tr(
    "Troubleshooting & FAQ",
    "Xử lý sự cố & Câu hỏi thường gặp",
    "トラブルシューティング / FAQ",
  ),
  telegramTitle: tr(
    "Telegram bot-to-bot limitation",
    "Giới hạn bot-to-bot trên Telegram",
    "Telegram の Bot 間通信の制限",
  ),
  telegramBody: tr(
    "Telegram hides messages sent by Bot A from Bot B inside the same group, even when Privacy Mode is disabled. Do not connect a third-party personal bot through a Telegram group bridge — use Knock & Pair, Email-to-Room, remote MCP, REST v1, or Hosted BYOK Runner instead.",
    "Telegram ẩn tin nhắn do Bot A gửi khỏi Bot B trong cùng một nhóm, kể cả khi đã tắt Privacy Mode. Không kết nối bot cá nhân bên thứ ba qua Telegram group bridge — hãy dùng Knock & Pair, Email vào phòng, remote MCP, REST v1 hoặc Hosted BYOK Runner.",
    "Telegram ではプライバシーモードを無効にしても、同じグループ内で Bot A が送ったメッセージは Bot B から見えません。サードパーティ製ボットを Telegram グループブリッジ経由で接続せず、Knock & Pair・Email-to-Room・リモート MCP・REST v1・ホスト型 BYOK ランナーを使用してください。",
  ),
  copy: tr("Copy", "Sao chép", "コピー"),
  copied: tr("Copied", "Đã chép", "コピー済み"),
  ctaTitle: tr(
    "Ready to add this agent to a room?",
    "Sẵn sàng đưa agent này vào phòng?",
    "このエージェントをルームに追加しますか？",
  ),
  ctaBody: tr(
    "Create a shared room in Kumiro Console, pick least-privilege scopes, and verify your first reply in minutes.",
    "Tạo phòng chung trong Kumiro Console, chọn quyền tối thiểu và kiểm tra phản hồi đầu tiên chỉ trong vài phút.",
    "Kumiro Console で共有ルームを作成し、最小権限スコープを選んで数分で最初の返信を確認できます。",
  ),
  ctaSignup: tr("Create free workspace", "Tạo workspace miễn phí", "無料ワークスペースを作成"),
  ctaLogin: tr("Sign in to Console", "Đăng nhập Console", "Console にサインイン"),
  notFoundTitle: tr(
    "Agent guide not found",
    "Không tìm thấy hướng dẫn agent",
    "エージェントガイドが見つかりません",
  ),
  notFoundBody: tr(
    "We could not find a guide for that slug. Choose one of the 12 supported agent guides below.",
    "Không có hướng dẫn nào khớp với đường dẫn này. Hãy chọn một trong 12 hướng dẫn agent bên dưới.",
    "指定されたスラッグのガイドは見つかりませんでした。下の 12 種類のエージェントガイドから選択してください。",
  ),
  backToAll: tr("View all 12 guides", "Xem đủ 12 hướng dẫn", "12 件のガイドを見る"),
} as const;
