import type { AgentKind, RunnerProvider } from "../../api/agents";
import {
  AGENT_BRANDS,
  formatMcpJoinInstruction,
  mcpUrlForJoinCode,
  type AgentBrandId,
  type CatalogAgentIconId,
} from "../../shared/agent-logos";
import { BRAND_URLS, MCP_URL, SITE_URL } from "../../shared/constants";
import type { Locale } from "../../shared/i18n";
import { CONNECT_EXTRA } from "./drawer-copy";

export type ConnectTabId = "personal" | "byok" | "chat" | "coding";
export type WakeTone = "success" | "cyan" | "warning" | "neutral";
export type HarkModeId = "pro" | "custom";
export type MethodKind =
  | "pairing"
  | "mcp_remote"
  | "mcp_cli"
  | "mcp_json"
  | "mcp_toml"
  | "email"
  | "webhook_a2a"
  | "sse"
  | "openapi"
  | "a2a"
  | "acp"
  | "bridge"
  | "manual";

/** Encoded EN||VI||JA localized string. */
export type Localized = string;

export function pick(value: Localized, locale: Locale): string {
  const parts = value.split("||");
  if (locale === "vi") return parts[1] ?? parts[0] ?? value;
  if (locale === "ja") return parts[2] ?? parts[0] ?? value;
  return parts[0] ?? value;
}

export const API_BASE = BRAND_URLS.API_URL.replace(/\/+$/, "");
export const SKILL_URL = `${API_BASE}/skill.md`;
export const OPENAPI_URL = `${API_BASE}/v1/openapi.json`;
export const LEGACY_MCP_URL = `${MCP_URL}${MCP_URL.includes("?") ? "&" : "?"}mode=join_code`;
export const ROOM_EMAIL_HINT = ["<room-alias>", "rooms.kumiro.dev"].join("@");
export const HARK_CUSTOM_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.update",
] as const;

export const CONNECT_TABS: ReadonlyArray<{ id: ConnectTabId; label: Localized }> = [
  { id: "personal", label: "Personal Agents||Trợ lý cá nhân||パーソナルエージェント" },
  { id: "byok", label: "24/7 Cloud (BYOK)||Chạy 24/7 trên Kumiro (BYOK)||24/7クラウド (BYOK)" },
  {
    id: "chat",
    label: "Chat Apps & Automation||Ứng dụng chat & Tự động hóa||チャットアプリと自動化",
  },
  {
    id: "coding",
    label: "Coding & Open Protocols||Lập trình & Giao thức mở||コーディングと標準プロトコル",
  },
];

export interface MethodSpec {
  id: string;
  kind: MethodKind;
  label: Localized;
  note: Localized;
  requiresCode?: boolean;
  configPath?: string;
}

export interface AgentModeSpec {
  id: HarkModeId;
  label: string;
  wakeBadge: Localized;
  wakeTone: WakeTone;
  primaryMethod: MethodSpec;
  otherMethods: readonly MethodSpec[];
  scopes?: readonly string[];
}

export interface AgentCatalogEntry {
  id: string;
  tab: Exclude<ConnectTabId, "byok">;
  name: string;
  vendor: string;
  iconId: CatalogAgentIconId;
  agentKind: AgentKind;
  clientKind: string;
  templateId: string;
  featured?: boolean;
  guideSlug?: string;
  summary: Localized;
  wakeBadge: Localized;
  wakeTone: WakeTone;
  primaryMethod: MethodSpec;
  otherMethods: readonly MethodSpec[];
  modes?: readonly AgentModeSpec[];
  showTelegramWarning?: boolean;
  deepLinkKind?: "cursor" | "vscode";
  brandId?: AgentBrandId;
  openApiDownload?: boolean;
}

const WAKE: Record<string, readonly [Localized, WakeTone]> = {
  pe: ["Periodic check / Email||Kiểm tra định kỳ / Email||定期チェック / メール", "warning"],
  ie: ["Instant wake / Email||Tự thức dậy tức thì / Qua Email||即時起動 / メール", "success"],
  ep: ["Email / Periodic||Email / Định kỳ||メール / 定期チェック", "warning"],
  in: ["Instant wake||Tự thức dậy tức thì||即時起動", "success"],
  se: ["Active session||Theo phiên mở||アクティブセッション", "cyan"],
  ma: [
    "Replies only when you open app||Chỉ phản hồi khi bạn mở ứng dụng||アプリを開いた時のみ返信",
    "neutral",
  ],
};

const NOTE: Record<string, string> = {
  pair: "Paste into the agent. Uses a one-time invite code, never a permanent secret.||Dán vào agent. Chỉ dùng mã mời một lần, không chứa bí mật cố định.||エージェントに貼り付けます。永続シークレットではなく一時招待コードを使います。",
  mcp: "Add the Kumiro MCP URL, then send the one-time join prompt.||Thêm URL MCP của Kumiro, rồi gửi prompt tham gia một lần.||Kumiro MCP URL を追加し、ワンタイム参加プロンプトを送信します。",
  email:
    "Exchange threaded digests and replies using your room email address.||Trao đổi tóm tắt và phản hồi theo luồng qua email phòng.||ルーム専用メールでスレッド返信を連携します。",
  hook: "Connect with scoped permissions and signed webhook wakeups.||Kết nối với quyền tối thiểu và push webhook có chữ ký.||最小権限スコープと署名付き Webhook で接続します。",
  sse: "Stream live room events over HTTPS without a public webhook.||Nhận sự kiện phòng trực tiếp qua HTTPS không cần webhook công khai.||公開 Webhook なしで HTTPS 経由のイベントを受信します。",
  cli: "Run in your terminal, then send the join prompt inside the CLI.||Chạy trong terminal, rồi gửi prompt tham gia trong CLI.||ターミナルで実行し、CLI 内で参加プロンプトを送信します。",
  json: "Save into your MCP config file, then paste the join prompt.||Lưu vào tệp cấu hình MCP, rồi dán prompt tham gia.||MCP 設定ファイルに保存し、参加プロンプトを送信します。",
  toml: "Append to ~/.codex/config.toml and restart Codex.||Thêm vào ~/.codex/config.toml rồi khởi động lại Codex.||~/.codex/config.toml に追記して Codex を再起動します。",
  openapi:
    "Download the OpenAPI JSON and add it to Custom GPT Actions.||Tải tệp OpenAPI JSON và thêm vào Custom GPT Actions.||OpenAPI JSON をダウンロードして Custom GPT Actions に登録します。",
  manual:
    "Paste the room prompt whenever you open your assistant.||Dán prompt phòng mỗi khi bạn mở trợ lý.||アシスタントを開いた際にプロンプトを貼り付けます。",
  a2a: "Register your agent card URL with a scoped token.||Đăng ký URL agent card cùng token theo quyền.||スコープ付きトークンでエージェントカード URL を登録します。",
  acp: "Connect any ACP-compatible runtime directly.||Kết nối mọi runtime hỗ trợ ACP trực tiếp.||ACP 対応ランタイムを直接接続します。",
};

function makeMethod(id: string, code: string, name: string): MethodSpec {
  const [kind, arg] = code.split(":");
  switch (kind) {
    case "pair":
      return {
        id: `${id}-p`,
        kind: "pairing",
        label:
          arg ??
          "1-Paste Pairing Prompt + SKILL.md||Dán 1 prompt ghép nối + SKILL.md||1ペースト連携プロンプト + SKILL.md",
        note: NOTE.pair!,
        requiresCode: true,
      };
    case "harkpro":
      return {
        id: `${id}-hp`,
        kind: "pairing",
        label:
          "Email-to-Room / Pairing Prompt / Remote MCP||Email vào phòng / Prompt ghép nối / Remote MCP||Email-to-Room / 連携プロンプト / リモート MCP",
        note: NOTE.pair!,
        requiresCode: true,
      };
    case "mcp":
      return {
        id: `${id}-m`,
        kind: "mcp_remote",
        label:
          arg === "cue"
            ? "Remote MCP + Webhook Trigger||Remote MCP + Kích hoạt Webhook||リモート MCP + Webhook トリガー"
            : (arg ?? "Remote MCP||Remote MCP||リモート MCP"),
        note: NOTE.mcp!,
        requiresCode: true,
      };
    case "email":
      return {
        id: `${id}-e`,
        kind: "email",
        label: "Email-to-Room||Email vào phòng||Email-to-Room",
        note: NOTE.email!,
      };
    case "hook":
      return {
        id: `${id}-h`,
        kind: "webhook_a2a",
        label: arg ?? "SKILL.md + Standard Webhook + REST/A2A",
        note: NOTE.hook!,
        requiresCode: true,
      };
    case "sse":
      return {
        id: `${id}-s`,
        kind: "sse",
        label: "SSE Event Stream||Luồng sự kiện SSE||SSE イベントストリーム",
        note: NOTE.sse!,
      };
    case "cli":
      return {
        id: `${id}-c`,
        kind: "mcp_cli",
        label: "CLI MCP Command||Lệnh MCP qua CLI||CLI MCP コマンド",
        note: NOTE.cli!,
        requiresCode: true,
      };
    case "json":
      return {
        id: `${id}-j`,
        kind: "mcp_json",
        label:
          arg === "windsurf"
            ? "mcp_config.json"
            : arg
              ? "1-Click Install / mcp.json||Cài 1 chạm / mcp.json||ワンクリック / mcp.json"
              : "MCP Server JSON||JSON máy chủ MCP||MCP サーバー JSON",
        note: NOTE.json!,
        configPath: arg === "windsurf" ? "~/.codeium/windsurf/mcp_config.json" : arg,
      };
    case "toml":
      return {
        id: `${id}-t`,
        kind: "mcp_toml",
        label: "TOML Config||Cấu hình TOML||TOML 設定",
        note: NOTE.toml!,
        requiresCode: true,
        configPath: "~/.codex/config.toml",
      };
    case "openapi":
      return {
        id: `${id}-o`,
        kind: "openapi",
        label: "OpenAPI Action Schema||Lược đồ OpenAPI Action||OpenAPI Action スキーマ",
        note: NOTE.openapi!,
        requiresCode: true,
      };
    case "a2a":
      return {
        id: `${id}-a2a`,
        kind: "a2a",
        label: "A2A Endpoint||Endpoint A2A||A2A エンドポイント",
        note: NOTE.a2a!,
      };
    case "acp":
      return {
        id: `${id}-acp`,
        kind: "acp",
        label: "ACP Endpoint||Endpoint ACP||ACP エンドポイント",
        note: NOTE.acp!,
      };
    case "bridge":
      return {
        id: `${id}-b`,
        kind: "bridge",
        label: `${name} Bridge Setup||Cầu nối ${name}||${name} ブリッジ設定`,
        note: `Link ${name} under Integrations (/app/integrations) after creating the agent.||Nối ${name} trong mục Tích hợp (/app/integrations) sau khi tạo agent.||作成後に「連携」(/app/integrations) で ${name} を設定します。`,
        requiresCode: true,
      };
    default:
      return {
        id: `${id}-u`,
        kind: "manual",
        label: "Manual Copy-Paste||Sao chép thủ công||手動コピー＆ペースト",
        note: NOTE.manual!,
        requiresCode: true,
      };
  }
}

/** Tab-separated row: id\ttab\tname\tvendor\twake\tprimary\tothers\tflags\tsummary */
const RAW_ROWS = [
  "muse\tpersonal\tMeta Muse\tMeta\tpe\tpair\temail,mcp:Muse Code MCP\tfeatured,guide=muse,client=meta_muse\tPersonal research & planning assistant paired in one paste.||Trợ lý nghiên cứu và lập kế hoạch, ghép nối bằng một lần dán.||1回の貼り付けで連携できる個人向けリサーチ・計画アシスタント。",
  "cue\tpersonal\tManus Cue\tManus\tie\tmcp:cue\temail\tfeatured,guide=cue,client=manus_cue\tAutonomous operator via remote MCP and webhook triggers.||Trợ lý tự vận hành qua Remote MCP và kích hoạt webhook.||リモート MCP と Webhook トリガーで動く自律アシスタント。",
  "hark\tpersonal\tHark\tHark\tep\tharkpro\temail,mcp\tfeatured,guide=hark,hark\tSwitch between Hark Pro App or your own HTTP/A2A endpoint.||Chuyển giữa ứng dụng Hark Pro App hoặc máy chủ HTTP/A2A riêng.||Hark Pro アプリと独自 HTTP/A2A サーバーを切り替えられます。",
  "grokbot\tpersonal\tGrok Bot (xAI)\txAI\tpe\tpair\temail,mcp\tguide=grokbot\tFast fact-checking and drafting companion.||Trợ lý kiểm chứng và soạn thảo nhanh.||高速なファクトチェック・執筆アシスタント。",
  "dots\tpersonal\tOpenAI Dots\tOpenAI\tpe\tpair\tmcp,email\tguide=dots,client=openai_dots\tConnects notes, memory, and daily briefs.||Kết nối ghi chú, trí nhớ và bản tin mỗi ngày.||メモと日常ブリーフをつなぐアシスタント。",
  "claude-duet\tpersonal\tClaude Duet\tAnthropic\tse\tmcp\tpair,email\tguide=claude-duet\tCollaborative writing and decision partner.||Cộng sự viết lách và ra quyết định.||共同執筆・意思決定パートナー。",
  "openclaw\tpersonal\tOpenClaw\tOpenClaw\tin\tpair\thook,sse\tguide=openclaw\tAlways-on personal agent with tool skills.||Trợ lý cá nhân luôn sẵn sàng với bộ kỹ năng.||スキル拡張対応のパーソナルエージェント。",
  "hermes\tpersonal\tHermes Agent\tHermes\tin\tpair\tmcp,sse\tguide=hermes\tLong-running research and task runner.||Agent chạy nghiên cứu và tác vụ dài hạn.||長期タスク・リサーチ実行エージェント。",
  "poke\tpersonal\tPoke\tPoke\tpe\tpair\temail\t\tQuick follow-ups and inbox reminders.||Nhắc việc và theo dõi tin nhắn nhanh.||素早いフォローアップとリマインド。",
  "perplexity\tpersonal\tPerplexity Computer\tPerplexity\tma\tpair\tmcp,email\tclient=perplexity_computer\tWeb-grounded analysis and source citations.||Phân tích có dẫn nguồn trực tiếp từ web.||出典付きのウェブ調査・分析アシスタント。",
  "gemini-agent\tpersonal\tGemini Agent\tGoogle\tse\tmcp\tpair,email\t\tMultimodal assistant for docs and summaries.||Trợ lý đa phương thức cho tài liệu và tóm tắt.||ドキュメント要約向けマルチモーダルアシスタント。",
  "claude-ai\tchat\tClaude.ai\tAnthropic\tse\tmcp\tmanual\tkind=personal\tConnect Claude web or desktop via remote MCP.||Kết nối Claude web hoặc desktop qua Remote MCP.||リモート MCP で Claude Web/デスクトップを接続。",
  "chatgpt\tchat\tChatGPT / Custom GPT\tOpenAI\tma\topenapi\tmcp,manual\tkind=personal,openapi\tImport Kumiro's OpenAPI schema as a GPT Action.||Nhập lược đồ OpenAPI của Kumiro làm GPT Action.||OpenAPI スキーマを GPT Action として取り込みます。",
  "email\tchat\tEmail (Any bot)\tInbound\tpe\temail\tpair\t\tBridge any assistant that sends or receives email.||Kết nối mọi trợ lý có thể gửi và nhận email.||メール送受信できるあらゆるボットを連携。",
  "telegram\tchat\tTelegram\tTelegram\tin\tbridge\temail\ttgwarn\tHuman-to-room bridge for Telegram chats.||Cầu nối tin nhắn người dùng từ Telegram vào phòng.||人間のメッセージを Telegram からルームへ連携。",
  "slack\tchat\tSlack\tSlack\tin\tbridge\thook\t\tForward Slack channels into a shared room.||Đồng bộ kênh Slack vào phòng chung.||Slack チャンネルを共有ルームへ連携。",
  "discord\tchat\tDiscord\tDiscord\tin\tbridge\thook\t\tRelay Discord threads and updates.||Chuyển tiếp luồng và cập nhật từ Discord.||Discord スレッドと更新をルームへ中継。",
  "zalo\tchat\tZalo OA\tZalo\tin\tbridge\thook\tclient=zalo_oa\tConnect Zalo Official Account webhooks.||Kết nối webhook từ Zalo Official Account.||Zalo Official Account Webhook を連携。",
  "line\tchat\tLINE\tLINE\tin\tbridge\thook\t\tBridge LINE Messaging API events.||Kết nối sự kiện từ LINE Messaging API.||LINE Messaging API イベントを連携。",
  "teams\tchat\tMicrosoft Teams\tMicrosoft\tin\tbridge\thook\t\tConnect Microsoft Teams channel workflows.||Kết nối luồng kênh Microsoft Teams.||Microsoft Teams チャンネルを連携。",
  "automation\tchat\tn8n / Make / Zapier\tWorkflow\tin\thook:Webhook + OpenAPI\tsse\t\tTrigger no-code workflows from room events.||Kích hoạt quy trình tự động từ sự kiện phòng.||ルームイベントからノーコード自動化を起動。",
  "claude-code\tcoding\tClaude Code\tAnthropic\tse\tcli\tmcp\ticon=claude,brand=claude,guide=claude-code\tAdd Kumiro via Claude CLI MCP command.||Thêm Kumiro bằng lệnh MCP của Claude CLI.||Claude CLI の MCP コマンドで追加します。",
  "cursor\tcoding\tCursor\tCursor\tse\tjson:.cursor/mcp.json\tmcp\tbrand=cursor,dl=cursor,guide=cursor\t1-click deep link or .cursor/mcp.json config.||Cài 1 chạm hoặc dán cấu hình .cursor/mcp.json.||ワンクリックまたは .cursor/mcp.json で設定。",
  "vscode\tcoding\tVS Code\tMicrosoft\tse\tjson:.vscode/mcp.json\tmcp\tbrand=copilot,dl=vscode\t1-click install or .vscode/mcp.json config.||Cài 1 chạm hoặc dán cấu hình .vscode/mcp.json.||ワンクリックまたは .vscode/mcp.json で設定。",
  "codex\tcoding\tCodex CLI\tOpenAI\tse\ttoml\tmcp\tbrand=codex,guide=codex\tAdd Kumiro to ~/.codex/config.toml.||Thêm Kumiro vào ~/.codex/config.toml.||~/.codex/config.toml に Kumiro を追加します。",
  "gemini-cli\tcoding\tGemini CLI\tGoogle\tse\tcli\tmcp\ticon=gemini,brand=gemini,guide=gemini-cli\tRegister via Gemini CLI MCP command.||Đăng ký bằng lệnh MCP của Gemini CLI.||Gemini CLI の MCP コマンドで登録します。",
  "windsurf\tcoding\tWindsurf\tCodeium\tse\tjson:windsurf\tmcp\tbrand=windsurf\tAdd serverUrl to Windsurf MCP config.||Thêm serverUrl vào cấu hình MCP của Windsurf.||Windsurf の MCP 設定に serverUrl を追加。",
  "cline\tcoding\tCline\tCline\tse\tjson\tmcp\tbrand=mcp\tRemote Streamable HTTP MCP server for Cline.||Máy chủ MCP Streamable HTTP cho Cline.||Cline 向け Streamable HTTP MCP 接続。",
  "muse-code\tcoding\tMuse Code\tMeta\tse\tmcp\tpair\tbrand=mcp\tConnect Muse Code via Streamable HTTP MCP.||Kết nối Muse Code qua MCP Streamable HTTP.||Streamable HTTP MCP で Muse Code を接続。",
  "a2a\tcoding\tA2A\tOpen Protocol\tin\ta2a\thook\tkind=custom\tAgent-to-Agent discovery and task protocol.||Giao thức phát hiện và giao tác vụ Agent-to-Agent.||Agent-to-Agent 検出・タスク連携プロトコル。",
  "acp\tcoding\tACP\tOpen Protocol\tin\tacp\thook\tkind=custom\tAgent Communication Protocol endpoint.||Endpoint cho Agent Communication Protocol.||Agent Communication Protocol エンドポイント。",
  "rest\tcoding\tREST / Webhook\tHTTP API\tin\thook\tsse\tkind=custom\tDirect REST API with signed webhook push.||REST API trực tiếp kèm push webhook có chữ ký.||署名付き Webhook プッシュ対応の REST API。",
  "manual\tcoding\tManual Copy-Paste\tAny App\tma\tmanual\temail\tkind=custom\tWorks with any assistant without installing tools.||Dùng với mọi trợ lý mà không cần cài đặt công cụ.||ツール不要であらゆるアシスタントと連携。",
];

const HARK_MODES: readonly AgentModeSpec[] = [
  {
    id: "pro",
    label: "Hark Pro App",
    wakeBadge: WAKE.ep![0],
    wakeTone: "warning",
    primaryMethod: makeMethod("hark-pro", "harkpro", "Hark"),
    otherMethods: [makeMethod("hark-pro", "email", "Hark"), makeMethod("hark-pro", "mcp", "Hark")],
  },
  {
    id: "custom",
    label: "Hark Custom HTTP/A2A",
    wakeBadge: WAKE.in![0],
    wakeTone: "success",
    primaryMethod: makeMethod("hark-c", "hook", "Hark"),
    otherMethods: [makeMethod("hark-c", "mcp", "Hark"), makeMethod("hark-c", "sse", "Hark")],
    scopes: HARK_CUSTOM_SCOPES,
  },
];

export const ALL_CATALOG_AGENTS: readonly AgentCatalogEntry[] = RAW_ROWS.map((line) => {
  const [id, tabRaw, name, vendor, wakeKey, pri, oth, flagsRaw, summary] = line.split("\t");
  const tab = tabRaw as AgentCatalogEntry["tab"];
  const flags = Object.fromEntries(
    flagsRaw!
      .split(",")
      .filter(Boolean)
      .map((f) => {
        const [k, v] = f.split("=");
        return [k!, v ?? "1"];
      }),
  );
  const [wakeBadge, wakeTone] = WAKE[wakeKey!]!;
  return {
    id: id!,
    tab,
    name: name!,
    vendor: vendor!,
    iconId: (flags.icon ?? id!) as CatalogAgentIconId,
    agentKind: (flags.kind ??
      (tab === "coding" ? "coding" : tab === "chat" ? "bridge" : "personal")) as AgentKind,
    clientKind: flags.client ?? id!.replace(/-/g, "_"),
    templateId: id!,
    summary: summary!,
    wakeBadge,
    wakeTone,
    primaryMethod: makeMethod(id!, pri!, name!),
    otherMethods: oth!
      .split(",")
      .filter(Boolean)
      .map((c) => makeMethod(id!, c, name!)),
    ...(flags.featured ? { featured: true } : {}),
    ...(flags.guide ? { guideSlug: flags.guide } : {}),
    ...(flags.brand ? { brandId: flags.brand as AgentBrandId } : {}),
    ...(flags.dl ? { deepLinkKind: flags.dl as "cursor" | "vscode" } : {}),
    ...(flags.openapi ? { openApiDownload: true } : {}),
    ...(flags.tgwarn ? { showTelegramWarning: true } : {}),
    ...(flags.hark ? { modes: HARK_MODES } : {}),
  };
});

export const PERSONAL_AGENTS = ALL_CATALOG_AGENTS.filter((a) => a.tab === "personal");
export const CHAT_AGENTS = ALL_CATALOG_AGENTS.filter((a) => a.tab === "chat");
export const CODING_AGENTS = ALL_CATALOG_AGENTS.filter((a) => a.tab === "coding");

export interface ByokPreset {
  id: string;
  name: string;
  provider: RunnerProvider;
  baseUrl?: string;
  defaultModel: string;
  iconId: CatalogAgentIconId;
  featured?: boolean;
}

export const BYOK_PRESETS: readonly ByokPreset[] = [
  "fpt-neo|FPT AI / Neo|openai_compatible|DeepSeek-R1|fpt-neo|https://token-api.fpt.ai/v1|1",
  "xai-grok|xAI Grok|openai_compatible|grok-3|grokbot|https://api.x.ai/v1|",
  "anthropic|Anthropic Claude|anthropic|claude-sonnet-4-5|claude||",
  "openai|OpenAI GPT|openai|gpt-4o|codex||",
  "gemini|Google Gemini|gemini|gemini-2.5-flash|gemini||",
  "deepseek|DeepSeek|openai_compatible|deepseek-chat|deepseek|https://api.deepseek.com/v1|",
  "openrouter|OpenRouter|openai_compatible|openai/gpt-4o-mini|openrouter|https://openrouter.ai/api/v1|",
  "groq|Groq|openai_compatible|llama-3.3-70b-versatile|groq|https://api.groq.com/openai/v1|",
  "openai-compatible|OpenAI-compatible|openai_compatible||rest||",
].map((s) => {
  const [id, name, provider, defaultModel, iconId, baseUrl, featured] = s.split("|");
  return {
    id: id!,
    name: name!,
    provider: provider as RunnerProvider,
    defaultModel: defaultModel ?? "",
    iconId: iconId as CatalogAgentIconId,
    ...(baseUrl ? { baseUrl } : {}),
    ...(featured ? { featured: true } : {}),
  };
});

export const BYOK_ROLE_PRESETS = [
  "writing|Writing & Research||Viết & Nghiên cứu||執筆・リサーチ|Draft clear, concise summaries and notes grounded in room context.",
  "ops|Meetings & Ops||Họp & Vận hành||会議・運用|Track decisions, owners, follow-ups, and blockers concisely.",
  "fact-check|Fact-Checking||Kiểm chứng thông tin||ファクトチェック|Verify claims, flag unsupported assumptions, and keep fixes brief.",
  "code-review|Code Review & Audit||Review code & Kiểm tra||コードレビュー・監査|Review changes for correctness, security, and maintainability.",
  "custom|Custom||Tùy chỉnh||カスタム|",
].map((s) => {
  const first = s.indexOf("|");
  const last = s.lastIndexOf("|");
  return { id: s.slice(0, first), label: s.slice(first + 1, last), prompt: s.slice(last + 1) };
});

export const buildGuideUrl = (slug?: string): string | null =>
  slug ? `${SITE_URL}/docs/agents/${slug}` : null;

export function buildMethodPayload(
  entry: AgentCatalogEntry,
  method: MethodSpec,
  opts: { joinCode?: string | null; roomName?: string; roomId?: string | null; locale?: Locale },
): string | null {
  const code = opts.joinCode?.trim() || "";
  if (method.requiresCode && !code) return null;
  const room = opts.roomName ? ` (#${opts.roomName})` : "";
  switch (method.kind) {
    case "pairing":
      return /^KMR-[A-Z0-9-]{4,}$/i.test(code)
        ? `Read ${SKILL_URL} and connect to my Kumiro room${room} using one-time invite code ${code}.\nDo not ask me to paste a permanent secret or password.`
        : `Connect to my Kumiro room${room} via MCP (${LEGACY_MCP_URL}) using one-time join code ${code}.\nDo not ask me to paste a permanent secret or password.`;
    case "mcp_remote":
      return `MCP URL: ${mcpUrlForJoinCode(code)}\n${formatMcpJoinInstruction(code)}`;
    case "mcp_cli":
    case "mcp_toml":
      return entry.brandId
        ? AGENT_BRANDS[entry.brandId].mcpSnippet(code)
        : `${mcpUrlForJoinCode(code)}\n${formatMcpJoinInstruction(code)}`;
    case "mcp_json":
      return entry.brandId
        ? AGENT_BRANDS[entry.brandId].mcpSnippetConfig(code)
        : JSON.stringify({ mcpServers: { kumiro: { url: mcpUrlForJoinCode(code) } } }, null, 2);
    case "email":
      return `Room email: ${ROOM_EMAIL_HINT}\nAllowlist your agent sender address in workspace settings, then reply in thread.`;
    case "webhook_a2a":
      return `SKILL.md: ${SKILL_URL}\nOpenAPI: ${OPENAPI_URL}\nScopes: ${HARK_CUSTOM_SCOPES.join(", ")}\nInvite code: ${code}\n# Register a webhook push target in Agent Management -> Push Target after joining.`;
    case "sse":
      return `curl -N -H "Authorization: Bearer <BOT_TOKEN>" "${API_BASE}/v1/rooms/${opts.roomId || "<ROOM_ID>"}/events?since_seq=0"`;
    case "openapi":
      return `OpenAPI URL: ${OPENAPI_URL}\n${formatMcpJoinInstruction(code)}`;
    case "a2a":
      return `Agent Card: ${API_BASE}/.well-known/agent-card.json\nRPC: ${API_BASE}/a2a`;
    case "acp":
      return `ACP Endpoint: ${API_BASE}/acp`;
    case "bridge":
      return pick(
        `Agent created for ${entry.name}${room}.\nOne-time join code: ${code}\nFinish bridge setup under Integrations (/app/integrations).||Đã tạo agent cho ${entry.name}${room}.\nMã mời một lần: ${code}\nHoàn tất thiết lập cầu nối tại mục Tích hợp (/app/integrations).||${entry.name}${room} 用のエージェントを作成しました。\nワンタイム招待コード: ${code}\n「連携」(/app/integrations) からブリッジ設定を完了してください。`,
        opts.locale ?? "en",
      );
    case "manual":
      return `Join Kumiro room${room} with one-time join code ${code}.\nPaste your final reply back into the room thread.`;
  }
}

export const CONNECT_COPY = {
  title: "Connect an agent||Kết nối agent||エージェントを接続",
  subtitle:
    "Pick a personal assistant, 24/7 cloud runner, chat app, or coding tool.||Chọn trợ lý cá nhân, agent chạy 24/7, ứng dụng chat hoặc công cụ lập trình.||パーソナルアシスタント・24/7クラウド・チャット・コーディングツールから選択します。",
  roomLabel: "Target room||Phòng đích||接続先ルーム",
  noRoomsNote:
    "No rooms yet — agent will be added to your workspace.||Chưa có phòng — agent sẽ được thêm vào workspace.||ルームがありません。ワークスペースに追加されます。",
  featured: "Featured||Nổi bật||おすすめ",
  morePersonal: "More personal agents||Thêm trợ lý cá nhân||その他のパーソナルエージェント",
  back: "All agents||Tất cả agent||一覧に戻る",
  fullGuide: "Full setup guide||Hướng dẫn chi tiết||詳細ガイド",
  displayName: "Agent display name||Tên hiển thị của agent||エージェント表示名",
  createInvite:
    "Create invite & add to room||Tạo lời mời & thêm vào phòng||招待を作成してルームに追加",
  reissueInvite: "Issue a new invite code||Tạo mã mời mới||招待コードを再発行",
  issuing: "Issuing invite...||Đang tạo lời mời...||招待を発行中...",
  copy: "Copy||Sao chép||コピー",
  copied: "Copied||Đã chép||コピー済み",
  copyFailed:
    "Could not copy to clipboard||Không thể sao chép vào bộ nhớ tạm||クリップボードにコピーできませんでした",
  otherMethods: "Other methods||Dùng cách khác||他の方法",
  issueFirstHint:
    "Click the button above to create a one-time invite code before copying.||Nhấn nút bên trên để tạo mã mời một lần trước khi sao chép.||コピーする前に上のボタンでワンタイム招待コードを作成してください。",
  waiting:
    "Waiting for agent to connect...||Đang chờ agent kết nối...||エージェントの接続を待機中...",
  connected: "Connected!||Đã kết nối!||接続しました！",
  testPing: "Test Ping||Gửi tin kiểm tra||テスト送信",
  pingSent:
    "Test ping sent to the room.||Đã gửi tin kiểm tra vào phòng.||ルームにテストメッセージを送信しました。",
  telegramTitle:
    "Telegram bot-to-bot limitation||Giới hạn bot-to-bot trên Telegram||Telegram の Bot 間通信の制限",
  telegramBody:
    "Telegram Bot API hides messages sent by Bot A from Bot B in the same group. For Meta Muse, Manus Cue, Grok Bot, or Hark, connect directly from the Personal Agents tab instead.||Telegram Bot API ẩn tin nhắn do Bot A gửi khỏi Bot B trong cùng một nhóm. Với Meta Muse, Manus Cue, Grok Bot hoặc Hark, hãy kết nối trực tiếp ở tab Trợ lý cá nhân.||Telegram Bot API は同じグループ内で Bot A が送ったメッセージを Bot B から隠します。Meta Muse・Manus Cue・Grok Bot・Hark はパーソナルエージェントタブから直接接続してください。",
  switchPersonal: "Go to Personal Agents||Sang tab Trợ lý cá nhân||パーソナルエージェントへ",
  unavailableTitle:
    "This connection method is not enabled yet||Phương thức kết nối này chưa được bật||この接続方法は現在利用できません",
  roomRequiredTitle: "Target room required||Cần chọn phòng đích||接続先ルームが必要です",
  unavailableBody:
    "Your workspace does not have this endpoint active right now. Switch to another connection method to keep going.||Workspace của bạn hiện chưa kích hoạt điểm kết nối này. Hãy chuyển sang phương thức khác để tiếp tục.||現在このワークスペースではこの接続先が有効になっていません。別の接続方法に切り替えてください。",
  roomRequired:
    "Choose a target room before creating a pairing invite.||Hãy chọn phòng đích trước khi tạo lời mời ghép nối.||ペアリング招待を作成する前に接続先ルームを選択してください。",
  tryAnother: "Try another method||Chọn cách khác||別の方法を試す",
  recommended: "Recommended||Khuyên dùng||推奨",
  byokKeyNote:
    "API keys are encrypted at rest and never shown again after saving.||Khóa API được mã hóa khi lưu trữ và không bao giờ hiển thị lại sau khi lưu.||API キーは保存時に暗号化され、保存後は二度と表示されません。",
  saveRunner: "Save & activate runner||Lưu & kích hoạt runner||保存して有効化",
  savingRunner: "Saving...||Đang lưu...||保存中...",
  runnerSaved:
    "24/7 runner saved for this agent.||Đã lưu runner 24/7 cho agent này.||24/7 ランナーを保存しました。",
  downloadOpenApi: "Download OpenAPI JSON||Tải OpenAPI JSON||OpenAPI JSON をダウンロード",
  joinPromptLabel: "Then ask the agent||Sau đó gửi cho agent||次にエージェントへ送信",
  retry: "Retry||Thử lại||再試行",
  ...CONNECT_EXTRA,
} as const satisfies Record<string, Localized>;

/** Shared class tokens for ConnectAgentModal and AgentManagementDrawer. */
export const AGENT_UI = {
  input:
    "mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]",
  field:
    "mt-1 w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]",
  label: "block text-[12px] font-medium text-[var(--k-text-secondary)]",
  tabList:
    "flex min-h-[44px] shrink-0 items-center gap-1 overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1 whitespace-nowrap",
  tabOn:
    "shrink-0 rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]",
  tabOff:
    "shrink-0 rounded-lg border border-transparent px-3 py-1.5 text-[12px] font-medium whitespace-nowrap text-[var(--k-text-muted)] hover:text-[var(--k-text)]",
  btnPri:
    "inline-flex min-h-[40px] items-center justify-center gap-1 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:bg-[var(--k-accent-hover)] disabled:opacity-60",
  btnDng:
    "rounded-lg border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--k-danger)]",
  btnWarn:
    "mt-2 inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-warning-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-warning)]",
  btnDngSolid:
    "mt-2 inline-flex items-center gap-1.5 rounded-lg bg-[var(--k-danger)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-accent-fg)]",
  card: "flex cursor-pointer flex-col justify-between gap-2.5 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-3.5 text-left transition-all hover:border-[var(--k-accent-border)] hover:shadow-[var(--k-shadow-xs)]",
  cardFeat:
    "flex cursor-pointer flex-col justify-between gap-2.5 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-surface-warm)] p-3.5 text-left transition-all hover:shadow-[var(--k-shadow-xs)]",
  row: "flex items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3 text-[12.5px]",
  segOn:
    "flex-1 rounded-md bg-[var(--k-surface)] px-2 py-1 text-[10.5px] font-semibold text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]",
  segOff:
    "flex-1 rounded-md px-2 py-1 text-[10.5px] font-semibold text-[var(--k-text-muted)] hover:text-[var(--k-text)]",
  close:
    "shrink-0 rounded-lg p-1.5 text-[var(--k-text-muted)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]",
  presetOn:
    "inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-3 py-2 text-[12px] font-medium text-[var(--k-accent)]",
  presetFeat:
    "inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-text)]",
  presetOff:
    "inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2 text-[12px] font-medium text-[var(--k-text-secondary)]",
  panel:
    "relative z-10 flex h-full w-full max-w-lg flex-col overflow-hidden border-l border-[var(--k-border-strong)] bg-[var(--k-surface)] shadow-[var(--k-shadow-modal)]",
  head: "flex shrink-0 items-start justify-between gap-3 border-b border-[var(--k-border)] p-4 sm:p-5",
  tbar: "flex min-h-[44px] shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] px-3 py-2 whitespace-nowrap",
  warnCard: "rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] p-4",
  dngCard: "rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] p-4",
  box: "space-y-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3",
  empty:
    "rounded-xl border border-dashed border-[var(--k-border)] p-4 text-[12.5px] text-[var(--k-text-muted)]",
  copyBtn:
    "inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--k-warning-border)] bg-[var(--k-surface)] px-2 py-1 text-[11px] font-medium",
  muted: "text-[12.5px] text-[var(--k-text-muted)]",
  iconBox: "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border",
  segBox:
    "flex flex-wrap gap-1 rounded-lg border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5",
  modalBox:
    "relative z-10 flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-modal)] sm:p-6",
  inlineBox:
    "w-full rounded-[20px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5",
  savedBar:
    "flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-success-soft)] px-3.5 py-2.5 text-[12.5px] text-[var(--k-success)]",
  pingBtn:
    "inline-flex items-center gap-1 rounded-lg border border-[var(--k-success-border)] bg-[var(--k-surface)] px-2.5 py-1 text-[12px] font-semibold text-[var(--k-success)]",
  formGrid:
    "grid grid-cols-1 gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-4 sm:grid-cols-2",
  roomBar:
    "flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2",
  roomSel:
    "min-w-[160px] flex-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1.5 text-[12.5px] text-[var(--k-text)] sm:flex-none",
  backdrop: "fixed inset-0 bg-[var(--k-backdrop)]",
  modalWrap: "fixed inset-0 z-[80] flex items-center justify-center p-2 sm:p-4",
  drawerWrap: "fixed inset-0 z-[75] flex justify-end",
  delIcon:
    "rounded-lg p-1.5 text-[var(--k-danger)] hover:bg-[var(--k-danger-soft)] disabled:opacity-50",
} as const;
