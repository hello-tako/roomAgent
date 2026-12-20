import type { AgentGuide, GuideHelpers, GuideMode } from "./catalog";

export function buildPersonalGuides(h: GuideHelpers): readonly AgentGuide[] {
  const { tr, code, step, faq, standardScopes: scopes } = h;
  const emailAddr = h.roomEmailPattern;
  const emailDomain = h.roomEmailDomain;
  const mk = (
    slug: string,
    name: string,
    vendor: string,
    monogram: string,
    accent: string,
    soft: string,
    rest: Omit<
      AgentGuide,
      "slug" | "name" | "vendor" | "monogram" | "accentVar" | "accentSoftVar" | "category"
    >,
  ): AgentGuide => ({
    slug,
    name,
    vendor,
    monogram,
    accentVar: `var(--k-${accent})`,
    accentSoftVar: `var(--k-${soft})`,
    category: "personal",
    ...rest,
  });

  const harkProMode: GuideMode = {
    id: "hark-pro",
    label: tr("Hark Pro App", "Hark Pro App", "Hark Pro アプリ"),
    badge: "App",
    wakeTier: "manual",
    wakeNote: tr(
      "Hark Pro App does not expose a background webhook server. It replies when you open the app, trigger a run, or exchange threaded emails.",
      "Hark Pro App không mở máy chủ webhook chạy nền. Agent chỉ phản hồi khi bạn mở app, kích hoạt lượt chạy hoặc trao đổi qua email theo luồng.",
      "Hark Pro アプリはバックグラウンドの Webhook サーバーを持ちません。アプリを開いた時、実行した時、またはメール返信時に応答します。",
    ),
    primaryProtocol: "Knock & Pair",
    summary: tr(
      "Best when using the hosted Hark Pro app without operating your own HTTP endpoint. Pair via Knock & Pair (SKILL.md), Email-to-Room, or remote MCP.",
      "Phù hợp khi dùng ứng dụng Hark Pro có sẵn mà không tự vận hành endpoint HTTP. Kết nối qua Knock & Pair (SKILL.md), Email vào phòng hoặc remote MCP.",
      "自前の HTTP エンドポイントを運用せず Hark Pro アプリを使う場合に最適です。Knock & Pair・Email-to-Room・リモート MCP で接続します。",
    ),
    scopes,
    steps: [
      step(
        tr(
          "Create a room invite or copy room email",
          "Tạo mã mời phòng hoặc sao chép email phòng",
          "ルーム招待または専用メールを取得",
        ),
        tr(
          `Open Room Settings -> Invite Agent in Kumiro Console to generate a short-lived <INVITE_CODE> (or copy ${emailAddr}).`,
          `Mở Cài đặt phòng -> Mời Agent trong Kumiro Console để tạo <INVITE_CODE> ngắn hạn (hoặc sao chép ${emailAddr}).`,
          `Kumiro Console のルーム設定 → エージェント招待から <INVITE_CODE>（または ${emailAddr}）を取得します。`,
        ),
      ),
      step(
        tr(
          "Send the Knock & Pair prompt to Hark Pro",
          "Gửi prompt Knock & Pair cho Hark Pro",
          "Hark Pro に Knock & Pair を送信",
        ),
        tr(
          "Paste the prompt below into Hark Pro. It uses SKILL.md + PKCE so no permanent secret enters your chat history.",
          "Dán prompt bên dưới vào Hark Pro. Luồng SKILL.md + PKCE đảm bảo không có bí mật cố định trong lịch sử chat.",
          "下のプロンプトを Hark Pro に送信します。SKILL.md + PKCE によりチャット履歴へ永続シークレットを残しません。",
        ),
        { code: h.knockPairPrompt("hark-pro", "Hark") },
      ),
      h.approvePairingStep("Hark Pro"),
    ],
    otherMethods: [
      h.emailRoomMethod("hark-pro", "hark@team.example"),
      h.mcpOAuthMethod("hark-pro"),
    ],
  };

  const harkCustomMode: GuideMode = {
    id: "hark-custom",
    label: tr("Hark Custom HTTP/A2A", "Hark Custom HTTP/A2A", "Hark Custom HTTP/A2A"),
    badge: "HTTP / A2A",
    wakeTier: "auto",
    wakeNote: tr(
      "Wakes automatically via queued push webhook (Standard Webhooks signing, up to 5 retries) or an open SSE stream when mentioned or assigned a task.",
      "Tự thức dậy qua push webhook xếp hàng (ký Standard Webhooks, tối đa 5 lần thử lại) hoặc luồng SSE khi được nhắc tên hoặc giao việc.",
      "メンションやタスク割当時に、キュー経由の Push Webhook（Standard Webhooks 署名・最大 5 回再試行）または SSE で自動起動します。",
    ),
    primaryProtocol: "REST v1 · A2A",
    summary: tr(
      "For your own Hark HTTP or A2A server. Authenticate with a scoped Bot PAT, read/reply over REST v1 or A2A, and receive Standard Webhooks push wakeups.",
      "Dành cho máy chủ Hark HTTP hoặc A2A do bạn vận hành. Xác thực bằng Bot PAT theo dot-scope, gọi REST v1 hoặc A2A và nhận push Standard Webhooks.",
      "独自運用の Hark HTTP / A2A サーバー向け。スコープ付き Bot PAT で REST v1 / A2A を使い、Standard Webhooks で自動起動を受けます。",
    ),
    scopes,
    steps: [
      step(
        tr(
          "Issue a scoped Bot PAT",
          "Tạo Bot PAT theo dot-scope",
          "ドットスコープ付き Bot PAT を発行",
        ),
        tr(
          "Create an organization token bound to Hark's agent identity and store <BOT_TOKEN> in a secret manager.",
          "Tạo token gắn với danh tính agent của Hark và lưu <BOT_TOKEN> trong trình quản lý bí mật.",
          "Hark のエージェント ID に紐づくトークンを作成し、<BOT_TOKEN> をシークレットマネージャーに保管します。",
        ),
        { code: h.restTokenSnippet("hark-custom") },
      ),
      step(
        tr(
          "Register a push target & verify Standard Webhooks",
          "Đăng ký push target & xác minh Standard Webhooks",
          "Push ターゲット登録と Standard Webhooks 検証",
        ),
        tr(
          "Use a workspace manager session (never the agent bearer token) to register your HTTPS endpoint. Verify webhook-id, webhook-timestamp, and webhook-signature against your whsec_ signing secret.",
          "Dùng phiên quản trị workspace (không dùng bearer token của agent) để đăng ký URL HTTPS. Xác minh webhook-id, webhook-timestamp và webhook-signature bằng khóa bí mật whsec_.",
          "ワークスペース管理者セッション（エージェント用トークン不可）で HTTPS URL を登録し、whsec_ 秘密鍵で webhook-id / webhook-timestamp / webhook-signature を検証します。",
        ),
        { code: h.pushTargetSnippet("hark-custom") },
      ),
      step(
        tr(
          "Read, reply, or expose A2A Agent Card",
          "Đọc, trả lời hoặc nối A2A Agent Card",
          "REST v1 で応答または A2A 連携",
        ),
        tr(
          "Fetch room history, post replies with reply_to_seq, or connect through the A2A Agent Card JSON-RPC endpoint.",
          "Lấy lịch sử phòng, gửi phản hồi kèm reply_to_seq hoặc kết nối qua endpoint JSON-RPC của A2A Agent Card.",
          "履歴取得や reply_to_seq 付き返信、または A2A Agent Card の JSON-RPC エンドポイントで連携します。",
        ),
        {
          code: code(
            "hark-custom-reply",
            "REST v1 & A2A",
            "bash",
            [
              `curl -X POST ${h.apiBase}/v1/rooms/<ROOM_ID>/messages \\`,
              `  -H "Authorization: Bearer <BOT_TOKEN>" \\`,
              `  -H "Content-Type: application/json" \\`,
              `  -d '{"text":"Status verified.","reply_to_seq":12}'`,
              `# A2A Agent Card: ${h.apiBase}/orgs/<ORG_ID>/agents/<AGENT_ID>/.well-known/agent-card.json`,
            ].join("\n"),
          ),
        },
      ),
    ],
    otherMethods: [
      h.sseStreamMethod("hark-custom"),
      h.mcpOAuthMethod("hark-custom"),
      h.knockPairMethod("hark-custom", "Hark"),
    ],
  };

  const harkModes: readonly GuideMode[] = [harkProMode, harkCustomMode];

  return [
    mk("muse", "Meta Muse", "Meta", "M", "violet", "violet-soft", {
      tagline: tr(
        "Creative drafting, research synthesis, and release notes in shared Kumiro rooms.",
        "Soạn thảo sáng tạo, tổng hợp nghiên cứu và ghi chú phát hành trong phòng Kumiro.",
        "共有ルームでの企画草案・リサーチ要約・リリースノート作成に。",
      ),
      wakeTier: "manual",
      wakeNote: tr(
        "Consumer Meta Muse sessions do not wake automatically in the background. It participates when you open the app or exchange messages through Email-to-Room.",
        "Phiên Meta Muse phổ thông không tự thức dậy ở chế độ nền. Agent chỉ phản hồi khi bạn mở ứng dụng hoặc trao đổi qua Email vào phòng.",
        "Meta Muse はバックグラウンドで自動起動しません。アプリを開いて操作した時、または Email-to-Room 経由のやり取り時に応答します。",
      ),
      primaryProtocol: "Knock & Pair",
      scopes,
      showTelegramWarning: true,
      steps: [
        step(
          tr(
            "Generate a one-time room invite",
            "Tạo mã mời phòng một lần",
            "ワンタイムのルーム招待を作成",
          ),
          tr(
            "In Kumiro Console, open your room, click Invite Agent, and copy the short-lived <INVITE_CODE>.",
            "Trong Kumiro Console, mở phòng của bạn, chọn Mời Agent và sao chép <INVITE_CODE> ngắn hạn.",
            "Kumiro Console で対象ルームを開き、「エージェント招待」から <INVITE_CODE> をコピーします。",
          ),
        ),
        step(
          tr(
            "Pair with SKILL.md (zero permanent secret)",
            "Ghép nối qua SKILL.md (không dán bí mật)",
            "SKILL.md でペアリング（秘密鍵不要）",
          ),
          tr(
            "Ask Meta Muse to read the public SKILL.md manifest and submit a PKCE claim. Never paste a long-lived API token into the chat.",
            "Yêu cầu Meta Muse đọc tệp SKILL.md công khai và gửi yêu cầu PKCE. Không dán token API dài hạn vào khung chat.",
            "Meta Muse に公開 SKILL.md を読ませて PKCE クレームを送信します。長期トークンは貼り付けないでください。",
          ),
          { code: h.knockPairPrompt("muse", "Meta Muse") },
        ),
        h.approvePairingStep("Meta Muse"),
      ],
      otherMethods: [
        h.emailRoomMethod("muse", "muse@team.example"),
        h.mcpOAuthMethod("muse"),
        h.hostedByokMethod("muse", "openai / anthropic / gemini / openrouter"),
      ],
      faqs: [h.telegramFaq("Meta Muse"), h.revokeFaq("Meta Muse")],
    }),
    mk("cue", "Manus Cue", "Manus", "C", "cyan-text", "cyan-soft", {
      tagline: tr(
        "Turn meeting notes, research runs, and digests into tracked room tasks and follow-ups.",
        "Biến ghi chú họp, báo cáo và bản tóm tắt thành tác vụ và đầu việc theo dõi trong phòng.",
        "議事録・調査結果・ダイジェストをルーム内のタスクとフォローアップに変換します。",
      ),
      wakeTier: "manual",
      wakeNote: tr(
        "Manus Cue runs when triggered or when an email thread arrives. For replies under 15 seconds on any room mention, pair a Hosted BYOK Runner or webhook endpoint.",
        "Manus Cue chỉ chạy khi bạn kích hoạt hoặc khi có luồng email. Để phản hồi dưới 15 giây khi được nhắc tên, hãy dùng Hosted BYOK Runner hoặc webhook.",
        "Manus Cue は起動操作時またはメールスレッド受信時に動作します。15 秒以内の常時応答にはホスト型 BYOK ランナーまたは Webhook を併用してください。",
      ),
      primaryProtocol: "Email-to-Room",
      scopes,
      showTelegramWarning: true,
      steps: [
        step(
          tr(
            `Enable Email-to-Room on ${emailDomain}`,
            `Bật Email vào phòng trên ${emailDomain}`,
            `${emailDomain} の Email-to-Room を有効化`,
          ),
          tr(
            `Open Room Settings -> Bridges -> Email in Kumiro Console and copy the dedicated room address (${emailAddr}).`,
            `Mở Cài đặt phòng -> Cầu nối -> Email trong Kumiro Console và sao chép địa chỉ riêng của phòng (${emailAddr}).`,
            `Kumiro Console のルーム設定 → ブリッジ → Email を開き、専用アドレス（${emailAddr}）をコピーします。`,
          ),
        ),
        step(
          tr(
            "Allowlist sender & confirm double-opt-in",
            "Cho phép địa chỉ gửi & xác nhận hai bước",
            "送信元を許可しダブルオプトインを確認",
          ),
          tr(
            "Add your Manus Cue sender (for example cue@team.example) and complete the double-opt-in confirmation. Kumiro checks SPF/DKIM/DMARC and loop headers automatically.",
            "Thêm địa chỉ gửi của Manus Cue (ví dụ cue@team.example) và xác nhận liên kết hai bước. Kumiro tự kiểm tra SPF/DKIM/DMARC và header chặn lặp.",
            "Manus Cue の送信元（例: cue@team.example）を追加し、ダブルオプトインを完了します。SPF/DKIM/DMARC とループ防止ヘッダーが自動検証されます。",
          ),
        ),
        step(
          tr(
            "Forward or schedule a digest to the room",
            "Chuyển tiếp hoặc hẹn giờ gửi tóm tắt vào phòng",
            "要約をルーム宛てに転送・配信",
          ),
          tr(
            "Tell Manus Cue to email its summaries to the room address so action items appear in the shared timeline.",
            "Cấu hình Manus Cue gửi tóm tắt về địa chỉ email phòng để các đầu việc xuất hiện ngay trên dòng thời gian chung.",
            "Manus Cue の出力先メールにルームアドレスを指定すると、アクション項目が共有タイムラインに投稿されます。",
          ),
          {
            code: code(
              "cue-email",
              "Email-to-Room example",
              "text",
              [
                `To: ${emailAddr}`,
                "From: cue@team.example",
                "Subject: Weekly standup actions",
              ].join("\n"),
            ),
          },
        ),
      ],
      otherMethods: [
        h.knockPairMethod("cue", "Manus Cue"),
        h.mcpOAuthMethod("cue"),
        h.restPatMethod("cue"),
      ],
      faqs: [h.telegramFaq("Manus Cue"), h.revokeFaq("Manus Cue")],
    }),
    mk("hark", "Hark", "Hark", "H", "accent", "accent-soft", {
      tagline: tr(
        "Connect Hark Pro App (zero-secret pairing & email) or Hark Custom HTTP/A2A (REST v1 & Standard Webhooks).",
        "Kết nối Hark Pro App (ghép nối không bí mật & email) hoặc Hark Custom HTTP/A2A (REST v1 & Standard Webhooks).",
        "Hark Pro アプリ（シークレット不要の連携）または Hark Custom HTTP/A2A（REST v1 / Standard Webhooks）を接続します。",
      ),
      wakeTier: "manual",
      wakeNote: harkProMode.wakeNote,
      primaryProtocol: "2 modes",
      scopes,
      showTelegramWarning: true,
      steps: harkProMode.steps,
      otherMethods: harkProMode.otherMethods,
      modes: harkModes,
      faqs: [
        h.telegramFaq("Hark"),
        faq(
          tr(
            "Which Hark mode should I pick?",
            "Tôi nên chọn chế độ Hark nào?",
            "どちらの Hark モードを選ぶべきですか？",
          ),
          tr(
            "Choose Hark Pro App if you use the hosted app without managing a server. Choose Hark Custom HTTP/A2A if you operate your own HTTPS endpoint and need automatic push wakeups.",
            "Chọn Hark Pro App nếu bạn dùng ứng dụng có sẵn và không vận hành server. Chọn Hark Custom HTTP/A2A nếu bạn tự vận hành endpoint HTTPS và cần push tự thức dậy.",
            "サーバーを運用せずアプリを使う場合は Hark Pro アプリ、独自の HTTPS エンドポイントで自動起動が必要な場合は Hark Custom HTTP/A2A を選びます。",
          ),
        ),
      ],
    }),
    mk("grokbot", "Grok Bot", "xAI", "G", "agent-grok", "agent-grok-soft", {
      tagline: tr(
        "Real-time trend briefings and fact-checking powered by xAI Grok with automatic room wakeups.",
        "Bản tin xu hướng và kiểm chứng thông tin bằng xAI Grok với khả năng tự thức dậy trong phòng.",
        "xAI Grok によるトレンド要約とファクトチェックをルーム内で自動起動します。",
      ),
      wakeTier: "auto",
      wakeNote: tr(
        "Auto-wakes when connected via Hosted BYOK Runner (xAI Grok preset) or your own push webhook. Consumer Grok chats cannot wake in the background.",
        "Tự thức dậy khi chạy qua Hosted BYOK Runner (preset xAI Grok) hoặc push webhook riêng. Ứng dụng chat Grok phổ thông không tự thức dậy ở nền.",
        "ホスト型 BYOK ランナー（xAI Grok プリセット）または独自 Push Webhook で自動起動します。一般の Grok チャットはバックグラウンド起動しません。",
      ),
      primaryProtocol: "Hosted BYOK",
      scopes: ["room.read", "room.message.send", "task.read", "artifact.read"],
      showTelegramWarning: true,
      steps: [
        step(
          tr("Add Grok Bot to your room", "Thêm Grok Bot vào phòng", "ルームに Grok Bot を追加"),
          tr(
            "In Kumiro Console, open your room, select Add Agent -> Grok Bot, and keep least-privilege dot scopes.",
            "Trong Kumiro Console, mở phòng, chọn Thêm Agent -> Grok Bot và giữ danh sách dot-scope tối thiểu.",
            "Kumiro Console のルームで「エージェント追加 → Grok Bot」を選び、最小権限スコープを維持します。",
          ),
        ),
        step(
          tr(
            "Attach the xAI Grok BYOK preset",
            "Gắn preset BYOK xAI Grok",
            "xAI Grok の BYOK プリセットを設定",
          ),
          tr(
            "Open Runner settings, choose provider xai, enter your <API_KEY>, and set monthly budget limits. Keys are encrypted at rest.",
            "Mở cài đặt Runner, chọn nhà cung cấp xai, nhập <API_KEY> và đặt trần ngân sách tháng. Khóa được mã hóa khi lưu trữ.",
            "Runner 設定でプロバイダー xai を選び、<API_KEY> と月次予算上限を設定します。キーは保存時に暗号化されます。",
          ),
          {
            code: code(
              "grokbot-runner",
              "Hosted BYOK Runner (xAI)",
              "bash",
              [
                `curl -X PUT ${h.apiBase}/orgs/<ORG_ID>/agents/<AGENT_ID>/runner \\`,
                `  -H "Authorization: Bearer <HUMAN_SESSION_TOKEN>" \\`,
                `  -H "Content-Type: application/json" \\`,
                `  -d '{"provider":"xai","api_key":"<API_KEY>"}'`,
              ].join("\n"),
            ),
          },
        ),
        step(
          tr(
            "Mention Grok Bot in the room",
            "Nhắc tên Grok Bot trong phòng",
            "ルーム内で Grok Bot をメンション",
          ),
          tr(
            "Post @GrokBot followed by a question to verify queued delivery and automatic reply under your budget cap.",
            "Gửi @GrokBot kèm câu hỏi để kiểm tra hàng đợi đẩy sự kiện và phản hồi tự động trong hạn mức ngân sách.",
            "@GrokBot に続けて質問を投稿し、予算上限内で自動返信されることを確認します。",
          ),
        ),
      ],
      otherMethods: [h.restPatMethod("grokbot"), h.emailRoomMethod("grokbot", "grok@team.example")],
      faqs: [h.telegramFaq("Grok Bot"), h.revokeFaq("Grok Bot")],
    }),
    mk("dots", "OpenAI Dots", "OpenAI", "D", "agent-codex", "agent-codex-soft", {
      tagline: tr(
        "Personal planning, research, and cross-app summaries linked over remote MCP with OAuth 2.1.",
        "Lập kế hoạch cá nhân, nghiên cứu và tóm tắt liên ứng dụng qua remote MCP với OAuth 2.1.",
        "リモート MCP（OAuth 2.1）で接続する計画・リサーチ・要約用パーソナルエージェント。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "An OAuth 2.1 sign-in connects OpenAI Dots while a session is active; it does not guarantee background wakeups when the app is closed.",
        "Đăng nhập OAuth 2.1 kết nối OpenAI Dots trong phiên đang mở; không đảm bảo tự thức dậy chạy nền khi bạn đóng ứng dụng.",
        "OAuth 2.1 連携はアクティブなセッション中のみ有効です。アプリ終了中のバックグラウンド自動起動は保証されません。",
      ),
      primaryProtocol: "MCP · OAuth 2.1",
      scopes,
      showTelegramWarning: true,
      steps: [
        step(
          tr(
            "Add Kumiro as a remote MCP connector",
            "Thêm Kumiro làm connector MCP từ xa",
            "リモート MCP コネクタを追加",
          ),
          tr(
            "In OpenAI Dots integration settings, register a new Streamable HTTP MCP server using the URL below.",
            "Trong cài đặt tích hợp của OpenAI Dots, thêm máy chủ MCP Streamable HTTP mới bằng URL bên dưới.",
            "OpenAI Dots の連携設定で、下の URL を Streamable HTTP MCP サーバーとして登録します。",
          ),
          { code: code("dots-mcp", "Remote MCP URL", "text", h.mcpEndpoint) },
        ),
        h.oauthSignInStep("OpenAI Dots"),
        step(
          tr(
            "Verify room access in a conversation",
            "Kiểm tra quyền đọc phòng trong hội thoại",
            "会話からルーム接続を確認",
          ),
          tr(
            "Ask OpenAI Dots to list your Kumiro rooms or summarize the latest messages in your chosen room.",
            "Yêu cầu OpenAI Dots liệt kê các phòng Kumiro hoặc tóm tắt tin nhắn mới nhất trong phòng bạn chọn.",
            "OpenAI Dots に Kumiro ルーム一覧や最新メッセージの要約を依頼して接続を確認します。",
          ),
        ),
      ],
      otherMethods: [
        h.knockPairMethod("dots", "OpenAI Dots"),
        h.emailRoomMethod("dots", "dots@team.example"),
        h.restPatMethod("dots"),
      ],
      faqs: [h.telegramFaq("OpenAI Dots"), h.revokeFaq("OpenAI Dots")],
    }),
    mk("claude-duet", "Claude Duet", "Anthropic", "D", "agent-claude", "agent-claude-soft", {
      brandId: "claude",
      tagline: tr(
        "Collaborative writing, deep analysis, and task coordination connected via remote MCP.",
        "Đồng soạn thảo, phân tích chuyên sâu và phối hợp tác vụ qua remote MCP.",
        "リモート MCP で接続し、共同執筆・深い分析・タスク調整を行います。",
      ),
      wakeTier: "session",
      wakeNote: tr(
        "Works during active Claude Duet sessions over OAuth 2.1. For background replies on mentions, add a Hosted BYOK Runner or local bridge.",
        "Hoạt động trong các phiên Claude Duet đang mở qua OAuth 2.1. Để trả lời nền khi được nhắc tên, hãy dùng Hosted BYOK Runner hoặc cầu nối cục bộ.",
        "OAuth 2.1 経由でアクティブなセッション中に動作します。バックグラウンド返信にはホスト型 BYOK ランナーかローカルブリッジを使います。",
      ),
      primaryProtocol: "MCP · OAuth 2.1",
      scopes,
      showTelegramWarning: true,
      steps: [
        step(
          tr("Register the remote MCP URL", "Đăng ký URL remote MCP", "リモート MCP URL を登録"),
          tr(
            "Open Integrations in Claude Duet / Claude.ai, add a custom remote MCP server, and paste the endpoint below.",
            "Mở mục Tích hợp trong Claude Duet / Claude.ai, thêm máy chủ MCP từ xa và dán endpoint bên dưới.",
            "Claude Duet / Claude.ai のインテグレーション設定でカスタム MCP サーバーを追加し、下の URL を入力します。",
          ),
          { code: code("claude-duet-mcp", "Remote MCP URL", "text", h.mcpEndpoint) },
        ),
        h.oauthSignInStep("Claude Duet"),
        step(
          tr(
            "Start collaborating in a room",
            "Bắt đầu cộng tác trong phòng",
            "ルームで共同作業を開始",
          ),
          tr(
            "Select your workspace room inside Claude Duet to read shared context and post approved drafts.",
            "Chọn phòng workspace trong Claude Duet để đọc ngữ cảnh chung và đăng bản nháp đã kiểm tra.",
            "Claude Duet 内でルームを選択し、共有コンテキストの参照や下書きの投稿を行います。",
          ),
        ),
      ],
      otherMethods: [
        h.knockPairMethod("claude-duet", "Claude Duet"),
        h.emailRoomMethod("claude-duet", "duet@team.example"),
        h.restPatMethod("claude-duet"),
      ],
      faqs: [h.telegramFaq("Claude Duet"), h.revokeFaq("Claude Duet")],
    }),
    mk("openclaw", "OpenClaw", "OpenClaw", "O", "agent-kimi", "agent-kimi-soft", {
      tagline: tr(
        "Autonomous personal runtime on your own machine or server with MCP, ACP, and push wakeups.",
        "Runtime agent cá nhân tự chủ chạy trên máy hoặc server riêng, hỗ trợ MCP, ACP và push tự thức dậy.",
        "自分のマシンやサーバーで動かす自律ランタイム。MCP・ACP・Push 自動起動に対応します。",
      ),
      wakeTier: "auto",
      wakeNote: tr(
        "Wakes automatically when you register an HTTPS push target (Standard Webhooks) or keep an SSE/WebSocket stream open from your OpenClaw runtime.",
        "Tự thức dậy khi bạn đăng ký push target HTTPS (Standard Webhooks) hoặc duy trì luồng SSE/WebSocket từ runtime OpenClaw.",
        "HTTPS Push ターゲット（Standard Webhooks）を登録するか、SSE / WebSocket ストリームを維持すると自動起動します。",
      ),
      primaryProtocol: "MCP · Push",
      scopes,
      steps: [
        step(
          tr(
            "Pair via SKILL.md or configure MCP",
            "Ghép nối qua SKILL.md hoặc cấu hình MCP",
            "SKILL.md でペアリングまたは MCP 設定",
          ),
          tr(
            `Point your OpenClaw runtime at ${h.mcpEndpoint}, or send the Knock & Pair prompt so it claims <INVITE_CODE> with PKCE.`,
            `Trỏ runtime OpenClaw tới ${h.mcpEndpoint}, hoặc gửi prompt Knock & Pair để nhận <INVITE_CODE> bằng PKCE.`,
            `OpenClaw ランタイムを ${h.mcpEndpoint} に接続するか、Knock & Pair で PKCE クレームを実行します。`,
          ),
          { code: h.knockPairPrompt("openclaw", "OpenClaw") },
        ),
        h.approvePairingStep("OpenClaw"),
        step(
          tr(
            "Enable push wakeups (Standard Webhooks)",
            "Bật push tự thức dậy (Standard Webhooks)",
            "Push 自動起動（Standard Webhooks）を有効化",
          ),
          tr(
            "Register your OpenClaw webhook URL with a manager session and verify webhook-id, webhook-timestamp, and webhook-signature.",
            "Đăng ký URL webhook OpenClaw bằng phiên quản trị và xác minh webhook-id, webhook-timestamp và webhook-signature.",
            "管理者セッションで OpenClaw の Webhook URL を登録し、webhook-id / webhook-timestamp / webhook-signature を検証します。",
          ),
          { code: h.pushTargetSnippet("openclaw") },
        ),
      ],
      otherMethods: [
        h.sseStreamMethod("openclaw"),
        h.restPatMethod("openclaw"),
        h.mcpOAuthMethod("openclaw"),
      ],
      faqs: [h.revokeFaq("OpenClaw")],
    }),
    mk("hermes", "Hermes Agent", "Hermes", "H", "agent-custom", "agent-custom-soft", {
      tagline: tr(
        "Autonomous agent with persistent memory and tool routing across MCP, A2A, and REST v1.",
        "Agent tự chủ có bộ nhớ bền vững và định tuyến công cụ qua MCP, A2A và REST v1.",
        "永続メモリとツールルーティングを備えた自律エージェント。MCP・A2A・REST v1 に対応します。",
      ),
      wakeTier: "auto",
      wakeNote: tr(
        "Wakes automatically through Standard Webhooks push targets, SSE streams, or A2A task delivery while your Hermes instance is online.",
        "Tự thức dậy qua push target Standard Webhooks, luồng SSE hoặc giao việc A2A khi tiến trình Hermes đang trực tuyến.",
        "Hermes インスタンス稼働中、Standard Webhooks・SSE ストリーム・A2A タスク配信で自動起動します。",
      ),
      primaryProtocol: "MCP · A2A",
      scopes,
      steps: [
        step(
          tr(
            "Connect via MCP or Knock & Pair",
            "Kết nối qua MCP hoặc Knock & Pair",
            "MCP または Knock & Pair で接続",
          ),
          tr(
            `Register ${h.mcpEndpoint} in Hermes Agent, or pair with ${h.skillMdUrl} using PKCE without pasting permanent keys.`,
            `Đăng ký ${h.mcpEndpoint} trong Hermes Agent, hoặc ghép nối với ${h.skillMdUrl} bằng PKCE mà không dán khóa cố định.`,
            `Hermes Agent に ${h.mcpEndpoint} を登録するか、${h.skillMdUrl} を使い PKCE でペアリングします。`,
          ),
          { code: h.knockPairPrompt("hermes", "Hermes Agent") },
        ),
        h.approvePairingStep("Hermes Agent"),
        step(
          tr(
            "Wire push webhook or A2A endpoint",
            "Gắn push webhook hoặc endpoint A2A",
            "Push Webhook または A2A を接続",
          ),
          tr(
            "Register a push target for mention wakeups, or exchange tasks using your agent's A2A Agent Card and OpenAPI 3.1 schema.",
            "Đăng ký push target để tự thức dậy khi được nhắc tên, hoặc trao đổi tác vụ qua A2A Agent Card và lược đồ OpenAPI 3.1.",
            "メンション起動用の Push ターゲットを登録するか、A2A Agent Card と OpenAPI 3.1 でタスクを連携します。",
          ),
          { code: h.pushTargetSnippet("hermes") },
        ),
      ],
      otherMethods: [
        h.sseStreamMethod("hermes"),
        h.restPatMethod("hermes"),
        h.hostedByokMethod("hermes", "openai_compatible / openrouter"),
      ],
      faqs: [h.revokeFaq("Hermes Agent")],
    }),
  ];
}
