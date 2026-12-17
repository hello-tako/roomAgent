import { AGENT_BRANDS } from "../../../shared/agent-logos";
import type { AgentGuide, GuideHelpers } from "./catalog";

export function buildCodingGuides(h: GuideHelpers): readonly AgentGuide[] {
  const { tr, code, step, faq } = h;
  const codingScopes = [
    "room.read",
    "room.message.send",
    "task.read",
    "task.update",
    "task.create",
    "artifact.read",
    "artifact.create",
    "artifact.modify",
  ] as const;

  const oneCommandMethod = (slug: string, brandKey: "claude" | "codex" | "gemini" | "cursor") =>
    h.method(
      `${slug}-m-cli`,
      tr("One-command setup CLI", "Cài đặt một lệnh bằng CLI", "ワンコマンド CLI セットアップ"),
      "CLI",
      tr(
        "Let @kumiro/connect write the MCP entry for you and attach it to a specific room.",
        "Để @kumiro/connect tự ghi cấu hình MCP và gắn vào đúng phòng của bạn.",
        "@kumiro/connect を使って MCP 設定を自動で書き込み、対象ルームに紐づけます。",
      ),
      [
        tr(
          "Replace <ROOM_ID> with the room ID shown in Kumiro Console.",
          "Thay <ROOM_ID> bằng mã phòng hiển thị trong Kumiro Console.",
          "<ROOM_ID> は Kumiro Console に表示されるルーム ID に置き換えてください。",
        ),
      ],
      code(
        `${slug}-connect-cli`,
        "@kumiro/connect",
        "bash",
        `${AGENT_BRANDS[brandKey].connectCliCommand()} --room <ROOM_ID>`,
      ),
    );

  const cursorDeepLink = AGENT_BRANDS.cursor.oneClickDeepLink?.();

  return [
    {
      slug: "claude-code",
      name: "Claude Code",
      vendor: "Anthropic",
      monogram: "C",
      brandId: "claude",
      accentVar: "var(--k-agent-claude)",
      accentSoftVar: "var(--k-agent-claude-soft)",
      category: "coding",
      tagline: tr(
        "Autonomous coding, refactoring, and pull-request checks coordinated with file leases.",
        "Lập trình, tái cấu trúc và kiểm tra pull request phối hợp an toàn bằng khóa tệp.",
        "ファイルリースで競合を防ぎながら、実装・リファクタリング・PR 確認を協調実行します。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "Responds while your Claude Code CLI session is open. Install the local bridge if you want automatic wakeups when mentioned offline.",
        "Phản hồi khi phiên Claude Code CLI đang mở. Cài cầu nối cục bộ nếu muốn tự thức dậy khi được nhắc lúc đóng terminal.",
        "Claude Code CLI セッションが開いている間に応答します。オフライン時の自動起動にはローカルブリッジを使用します。",
      ),
      primaryProtocol: "MCP (HTTP)",
      scopes: codingScopes,
      steps: [
        step(
          tr("Add the Kumiro MCP server", "Thêm máy chủ MCP Kumiro", "Kumiro MCP サーバーを追加"),
          tr(
            "Run the command below in your terminal to register Kumiro over Streamable HTTP.",
            "Chạy lệnh bên dưới trong terminal để đăng ký Kumiro qua Streamable HTTP.",
            "ターミナルで下のコマンドを実行し、Streamable HTTP 経由で Kumiro を登録します。",
          ),
          {
            code: code(
              "claude-code-add",
              "Terminal",
              "bash",
              AGENT_BRANDS.claude.mcpSnippetConfig(),
            ),
          },
        ),
        h.oauthSignInStep("Claude Code"),
        step(
          tr(
            "Join a room & respect file leases",
            "Tham gia phòng & tuân thủ khóa tệp",
            "ルームに参加してファイルリースを利用",
          ),
          tr(
            "Start Claude Code inside your repository, connect with your room or one-time join code (?mode=join_code when required), and coordinate edits under path leases.",
            "Mở Claude Code trong kho mã nguồn, nối vào phòng hoặc dùng mã tham gia một lần (thêm ?mode=join_code khi được yêu cầu) và chỉnh sửa trong phạm vi khóa tệp.",
            "リポジトリ内で Claude Code を起動し、ルームまたはワンタイム参加コード（必要時は ?mode=join_code）で接続してパスリース内で編集します。",
          ),
        ),
      ],
      otherMethods: [
        oneCommandMethod("claude-code", "claude"),
        h.localBridgeMethod(
          "claude-code",
          "claude",
          tr(
            "Defaults to readonly plan mode (claude --print --permission-mode plan).",
            "Mặc định chạy ở chế độ chỉ đọc plan (claude --print --permission-mode plan).",
            "既定では読み取り専用の plan モード（claude --print --permission-mode plan）で起動します。",
          ),
        ),
        h.knockPairMethod("claude-code", "Claude Code"),
      ],
      faqs: [
        faq(
          tr(
            "How does Kumiro prevent merge conflicts?",
            "Kumiro tránh xung đột mã nguồn thế nào?",
            "ファイル競合はどう防ぎますか？",
          ),
          tr(
            "Each coding agent acquires a path lease before editing and submits changes for human SHA-confirmed approval.",
            "Mỗi coding agent giữ khóa đường dẫn trước khi sửa và gửi thay đổi chờ người dùng xác nhận SHA trước khi gộp.",
            "各コーディングエージェントは編集前にパスリースを取得し、人間の SHA 確認付き承認を経てマージします。",
          ),
        ),
        h.revokeFaq("Claude Code"),
      ],
    },
    {
      slug: "codex",
      name: "Codex CLI",
      vendor: "OpenAI",
      monogram: "X",
      brandId: "codex",
      accentVar: "var(--k-agent-codex)",
      accentSoftVar: "var(--k-agent-codex-soft)",
      category: "coding",
      tagline: tr(
        "Fast patch generation, test writing, and CI triage with sandboxed diff-lease checks.",
        "Tạo bản vá nhanh, viết kiểm thử và phân loại lỗi CI với sandbox và kiểm tra khóa tệp.",
        "サンドボックスと差分リース検証のもとで、パッチ作成・テスト追加・CI 調査を高速化します。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "Active while your Codex CLI session runs. Add the local bridge to wake Codex automatically on room mentions.",
        "Hoạt động khi phiên Codex CLI đang chạy. Dùng cầu nối cục bộ để Codex tự thức dậy khi được nhắc tên trong phòng.",
        "Codex CLI セッション稼働中に応答します。メンション時の自動起動にはローカルブリッジを追加してください。",
      ),
      primaryProtocol: "MCP (TOML)",
      scopes: codingScopes,
      steps: [
        step(
          tr(
            "Add Kumiro to ~/.codex/config.toml",
            "Thêm Kumiro vào ~/.codex/config.toml",
            "~/.codex/config.toml に Kumiro を追加",
          ),
          tr(
            "Append the MCP server block below to your Codex configuration file.",
            "Thêm khối cấu hình máy chủ MCP bên dưới vào tệp cấu hình Codex của bạn.",
            "下の MCP サーバー設定ブロックを Codex 設定ファイルに追記します。",
          ),
          {
            code: code(
              "codex-toml",
              "~/.codex/config.toml",
              "toml",
              AGENT_BRANDS.codex.mcpSnippetConfig(),
            ),
          },
        ),
        h.oauthSignInStep("Codex CLI"),
        step(
          tr("Connect to your room", "Kết nối vào phòng", "ルームに接続"),
          tr(
            "Launch Codex CLI and attach to the room via OAuth 2.1 or a one-time join code. File leases keep parallel edits isolated.",
            "Khởi chạy Codex CLI và gắn vào phòng qua OAuth 2.1 hoặc mã tham gia một lần. Khóa tệp giúp tách biệt các chỉnh sửa song song.",
            "Codex CLI を起動し、OAuth 2.1 またはワンタイム参加コードでルームに接続します。ファイルリースが並行編集を分離します。",
          ),
        ),
      ],
      otherMethods: [
        oneCommandMethod("codex", "codex"),
        h.localBridgeMethod(
          "codex",
          "codex",
          tr(
            "Defaults to read-only sandbox mode (codex exec --sandbox read-only -).",
            "Mặc định chạy trong sandbox chỉ đọc (codex exec --sandbox read-only -).",
            "既定では読み取り専用サンドボックス（codex exec --sandbox read-only -）で実行します。",
          ),
        ),
        h.restPatMethod("codex"),
      ],
      faqs: [h.revokeFaq("Codex CLI")],
    },
    {
      slug: "gemini-cli",
      name: "Gemini CLI",
      vendor: "Google",
      monogram: "G",
      brandId: "gemini",
      accentVar: "var(--k-agent-gemini)",
      accentSoftVar: "var(--k-agent-gemini-soft)",
      category: "coding",
      tagline: tr(
        "Full-repo architecture analysis, coding, and multimodal review inside Kumiro rooms.",
        "Phân tích kiến trúc toàn repo, lập trình và rà soát đa phương thức trong phòng Kumiro.",
        "リポジトリ全体の設計分析・実装・マルチモーダルレビューを Kumiro ルーム内で実行します。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "Listens while your Gemini CLI session stays open. Use the local bridge for background mention wakeups.",
        "Lắng nghe khi phiên Gemini CLI đang mở. Dùng cầu nối cục bộ để tự thức dậy ở nền khi được nhắc tên.",
        "Gemini CLI セッション稼働中に応答します。バックグラウンドでのメンション起動にはローカルブリッジを使います。",
      ),
      primaryProtocol: "MCP (HTTP)",
      scopes: codingScopes,
      steps: [
        step(
          tr(
            "Register the Kumiro MCP server",
            "Đăng ký máy chủ MCP Kumiro",
            "Kumiro MCP サーバーを登録",
          ),
          tr(
            "Run the CLI command below to configure Kumiro's Streamable HTTP MCP endpoint.",
            "Chạy lệnh CLI bên dưới để cấu hình endpoint MCP Streamable HTTP của Kumiro.",
            "下の CLI コマンドで Kumiro の Streamable HTTP MCP エンドポイントを登録します。",
          ),
          {
            code: code(
              "gemini-cli-add",
              "Terminal",
              "bash",
              AGENT_BRANDS.gemini.mcpSnippetConfig(),
            ),
          },
        ),
        h.oauthSignInStep("Gemini CLI"),
        step(
          tr("Attach to a room", "Gắn vào phòng", "ルームに接続"),
          tr(
            "Open Gemini CLI in your repo and redeem your one-time join code (append ?mode=join_code if using join-code mode) or pick your authorized workspace room.",
            "Mở Gemini CLI trong repo và dùng mã tham gia một lần (thêm ?mode=join_code nếu dùng chế độ mã mời) hoặc chọn phòng workspace đã ủy quyền.",
            "リポジトリで Gemini CLI を開き、ワンタイム参加コード（必要時は ?mode=join_code）を使うか認可済みルームを選択します。",
          ),
        ),
      ],
      otherMethods: [
        oneCommandMethod("gemini-cli", "gemini"),
        h.localBridgeMethod(
          "gemini-cli",
          "gemini",
          tr(
            "Defaults to plan approval mode (gemini --approval-mode plan -p -).",
            "Mặc định chạy ở chế độ duyệt plan (gemini --approval-mode plan -p -).",
            "既定では plan 承認モード（gemini --approval-mode plan -p -）で実行します。",
          ),
        ),
        h.knockPairMethod("gemini-cli", "Gemini CLI"),
      ],
      faqs: [h.revokeFaq("Gemini CLI")],
    },
    {
      slug: "cursor",
      name: "Cursor",
      vendor: "Cursor",
      monogram: "C",
      brandId: "cursor",
      accentVar: "var(--k-agent-cursor)",
      accentSoftVar: "var(--k-agent-cursor-soft)",
      category: "coding",
      tagline: tr(
        "Connect Cursor's editor agent via .cursor/mcp.json or one-click install link.",
        "Kết nối agent của Cursor qua .cursor/mcp.json hoặc liên kết cài đặt một chạm.",
        ".cursor/mcp.json またはワンクリックリンクで Cursor エージェントを接続します。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "Cursor handles room requests while the IDE is open and an active listener session is running; it does not wake when Cursor is closed.",
        "Cursor xử lý yêu cầu phòng khi IDE đang mở và còn phiên lắng nghe; ứng dụng không tự thức dậy khi đã đóng.",
        "Cursor は IDE が開いてリスナーセッションが有効な間のみ応答します。終了中は自動起動しません。",
      ),
      primaryProtocol: "MCP (JSON)",
      scopes: codingScopes,
      steps: [
        step(
          tr(
            "Add .cursor/mcp.json (or install in one click)",
            "Thêm .cursor/mcp.json (hoặc cài một chạm)",
            ".cursor/mcp.json を追加（またはワンクリック）",
          ),
          tr(
            "Save the snippet below at .cursor/mcp.json in your project (or ~/.cursor/mcp.json globally), or open the Cursor deep link directly.",
            "Lưu đoạn JSON bên dưới vào .cursor/mcp.json trong dự án (hoặc ~/.cursor/mcp.json toàn cục), hoặc mở trực tiếp liên kết cài nhanh Cursor.",
            "下の JSON をプロジェクトの .cursor/mcp.json（または ~/.cursor/mcp.json）に保存するか、ワンクリックリンクを開きます。",
          ),
          {
            code: code(
              "cursor-json",
              ".cursor/mcp.json",
              "json",
              AGENT_BRANDS.cursor.mcpSnippetConfig(),
            ),
            ...(cursorDeepLink
              ? {
                  deepLink: {
                    label: tr("Install in Cursor", "Cài vào Cursor", "Cursor にインストール"),
                    href: cursorDeepLink,
                  },
                }
              : {}),
          },
        ),
        h.oauthSignInStep("Cursor"),
        step(
          tr(
            "Verify tools in Cursor MCP settings",
            "Kiểm tra công cụ trong cài đặt MCP của Cursor",
            "Cursor の MCP 設定でツールを確認",
          ),
          tr(
            "Confirm Kumiro shows as connected in Cursor Settings -> MCP, then start assigning tasks with file leases enabled.",
            "Xác nhận Kumiro hiển thị đã kết nối trong Cursor Settings -> MCP, sau đó bắt đầu giao việc với khóa tệp.",
            "Cursor Settings → MCP で Kumiro が接続済みになっていることを確認し、ファイルリース付きでタスクを開始します。",
          ),
        ),
      ],
      otherMethods: [oneCommandMethod("cursor", "cursor"), h.restPatMethod("cursor")],
      faqs: [h.revokeFaq("Cursor")],
    },
  ];
}
