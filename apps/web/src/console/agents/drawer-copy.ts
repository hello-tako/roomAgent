import type { Locale } from "../../shared/i18n";

export type Triplet = readonly [en: string, vi: string, ja: string];

export const tr = (locale: Locale, [en, vi, ja]: Triplet): string =>
  locale === "vi" ? vi : locale === "ja" ? ja : en;

export const DRAWER_TAB_IDS = [
  "profile",
  "rooms",
  "push",
  "email",
  "runner",
  "tokens",
  "danger",
] as const;

export type DrawerTabId = (typeof DRAWER_TAB_IDS)[number];

export const DRAWER_TAB_LABELS: Record<DrawerTabId, Triplet> = {
  profile: ["Profile", "Hồ sơ", "プロフィール"],
  rooms: ["Rooms", "Phòng", "ルーム"],
  push: ["Push Target", "Đích đẩy", "プッシュ先"],
  email: ["Email-to-Room", "Email vào phòng", "Email-to-Room"],
  runner: ["BYOK Runner", "BYOK Runner", "BYOK ランナー"],
  tokens: ["Tokens", "Token", "トークン"],
  danger: ["Danger zone", "Vùng nguy hiểm", "危険ゾーン"],
};

export const DRAWER_OFF_COPY: Record<string, readonly [Triplet, Triplet]> = {
  push: [
    ["Push targets are unavailable", "Đích đẩy chưa khả dụng", "プッシュ先は利用できません"],
    [
      "Webhook push delivery is not active on this workspace yet.",
      "Tính năng gửi webhook đẩy chưa được bật trên workspace này.",
      "このワークスペースでは Webhook プッシュ配信がまだ有効になっていません。",
    ],
  ],
  runner: [
    ["BYOK Runner is unavailable", "BYOK Runner chưa khả dụng", "BYOK ランナーは利用できません"],
    [
      "Hosted runner configuration is not enabled on this workspace yet.",
      "Cấu hình runner lưu trữ chưa được bật trên workspace này.",
      "このワークスペースではホスト型ランナー設定がまだ有効になっていません。",
    ],
  ],
  tokens: [
    ["Tokens are unavailable", "Token chưa khả dụng", "トークンは利用できません"],
    [
      "Personal access token listing is not enabled on this workspace yet.",
      "Danh sách token truy cập cá nhân chưa được bật trên workspace này.",
      "このワークスペースではパーソナルアクセストークン一覧がまだ有効になっていません。",
    ],
  ],
};

export const DRAWER_COPY = {
  modAuto: ["Auto-post", "Tự động đăng", "自動投稿"],
  modApprove: ["Approve before posting", "Duyệt trước khi đăng", "投稿前に承認"],
  modReadOnly: ["Read only", "Chỉ đọc", "読み取り専用"],
  pushWebhook: ["Webhook", "Webhook", "Webhook"],
  pushStandardWebhooks: ["Standard Webhooks", "Standard Webhooks", "Standard Webhooks"],
  pushMcpEvent: ["MCP Event", "Sự kiện MCP", "MCP イベント"],
  pushA2a: ["A2A Push", "A2A Push", "A2A プッシュ"],
  pushBotApi: ["Bot API", "Bot API", "Bot API"],
  sigFormatLabel: ["Signature format", "Định dạng chữ ký", "署名フォーマット"],
  sigFormatAria: ["Signature format", "Định dạng chữ ký", "署名フォーマット"],
  sigKumiroV1: ["Kumiro v1 (HMAC-SHA256)", "Kumiro v1 (HMAC-SHA256)", "Kumiro v1 (HMAC-SHA256)"],
  sigStandardWebhooks: [
    "Standard Webhooks (webhook-signature)",
    "Standard Webhooks (webhook-signature)",
    "Standard Webhooks (webhook-signature)",
  ],
  sigBadgeKumiroV1: ["Kumiro v1 HMAC", "Chữ ký Kumiro v1", "Kumiro v1 署名"],
  sigBadgeStandard: ["Standard Webhooks", "Chữ ký Standard Webhooks", "Standard Webhooks 署名"],
  pushUrlLabel: ["Endpoint URL", "URL đích", "エンドポイント URL"],
  testPing: ["Test Ping", "Gửi tin kiểm tra", "テスト送信"],
  pinging: ["Sending…", "Đang gửi…", "送信中…"],
  pingSent: [
    "Test ping sent to the room.",
    "Đã gửi tin kiểm tra vào phòng.",
    "ルームにテストメッセージを送信しました。",
  ],
  pingNoRoom: [
    "No target room available for test ping.",
    "Chưa có phòng đích để gửi tin kiểm tra.",
    "テスト送信先のルームがありません。",
  ],
  pingUnavailable: [
    "Test ping is unavailable while this agent is paused or unreachable.",
    "Không thể gửi tin kiểm tra khi agent đang tạm khóa hoặc không khả dụng.",
    "エージェントが一時停止中または読み込み失敗のためテスト送信できません。",
  ],
  statusActive: ["Active", "Đang hoạt động", "稼働中"],
  statusSuspended: ["Suspended", "Đã tạm khóa", "一時停止中"],
  statusTripped: ["Breaker tripped", "Đã ngắt mạch", "ブレーカー作動"],
  kindPersonal: ["Personal", "Cá nhân", "パーソナル"],
  kindCoding: ["Coding", "Lập trình", "コーディング"],
  kindByok: ["BYOK", "BYOK", "BYOK"],
  kindStarter: ["Starter", "Cơ bản", "スターター"],
  kindBridge: ["Bridge", "Cầu nối", "ブリッジ"],
  kindCustom: ["Custom", "Tùy chỉnh", "カスタム"],
  loadFailed: [
    "Could not load agent.",
    "Không thể tải thông tin agent.",
    "エージェントを読み込めませんでした。",
  ],
  chooseRoom: ["Choose a room…", "Chọn phòng…", "ルームを選択…"],
  actionFailed: ["Action failed.", "Thao tác thất bại.", "操作に失敗しました。"],
  profileSaved: [
    "Agent profile saved",
    "Đã lưu hồ sơ agent",
    "エージェントのプロフィールを保存しました",
  ],
  pushAdded: ["Push target added", "Đã thêm đích đẩy", "プッシュ先を追加しました"],
  modelKeyRequired: [
    "Model and API key are required.",
    "Cần nhập mô hình và khóa API.",
    "モデルと API キーは必須です。",
  ],
  runnerSaved: [
    "Runner configuration saved",
    "Đã lưu cấu hình runner",
    "ランナー設定を保存しました",
  ],
  loadingAgent: ["Loading agent…", "Đang tải agent…", "エージェントを読み込み中…"],
  displayName: ["Display name", "Tên hiển thị", "表示名"],
  moderationMode: ["Moderation mode", "Chế độ kiểm duyệt", "モデレーション設定"],
  description: ["Description", "Mô tả", "説明"],
  systemPrompt: ["System prompt", "Chỉ dẫn hệ thống", "システムプロンプト"],
  saving: ["Saving…", "Đang lưu…", "保存中…"],
  saveChanges: ["Save changes", "Lưu thay đổi", "変更を保存"],
  addedToRoom: ["Added to room", "Đã thêm vào phòng", "ルームに追加しました"],
  selectRoomAria: ["Select room to add", "Chọn phòng để thêm", "追加するルームを選択"],
  add: ["Add", "Thêm", "追加"],
  checkingRooms: [
    "Checking room memberships…",
    "Đang kiểm tra danh sách phòng…",
    "ルーム参加状況を確認中…",
  ],
  noRooms: [
    "Not assigned to any rooms yet.",
    "Chưa được thêm vào phòng nào.",
    "まだどのルームにも参加していません。",
  ],
  remove: ["Remove", "Gỡ", "外す"],
  targetKindAria: ["Target kind", "Loại đích đẩy", "プッシュ先の種類"],
  addPushTarget: ["Add push target", "Thêm đích đẩy", "プッシュ先を追加"],
  copySecretTitle: [
    "Copy signing secret now (shown once)",
    "Sao chép khóa ký ngay bây giờ (chỉ hiển thị một lần)",
    "署名シークレットを今すぐコピーしてください（一度のみ表示）",
  ],
  copy: ["Copy", "Sao chép", "コピー"],
  copied: ["Copied", "Đã chép", "コピー済み"],
  copyFailed: [
    "Could not copy to clipboard",
    "Không thể sao chép vào bộ nhớ tạm",
    "クリップボードにコピーできませんでした",
  ],
  noPushTargets: [
    "No push targets configured.",
    "Chưa cấu hình đích đẩy nào.",
    "プッシュ先はまだ設定されていません。",
  ],
  emailTitle: ["Email-to-Room", "Email vào phòng", "Email-to-Room"],
  verifiedSender: [
    "Verified sender address",
    "Địa chỉ người gửi đã xác minh",
    "認証済み送信元アドレス",
  ],
  emailNote: [
    "Email-to-room routing activates once configured by your workspace administrator. Verified sender addresses appear here automatically.",
    "Định tuyến email vào phòng sẽ kích hoạt sau khi quản trị viên workspace cấu hình. Địa chỉ người gửi đã xác minh sẽ tự động hiển thị tại đây.",
    "ワークスペース管理者が設定すると Email-to-Room が有効になります。認証済みの送信元アドレスはここに自動で表示されます。",
  ],
  activeRunner: ["Active runner", "Runner đang chạy", "稼働中のランナー"],
  keyWord: ["key", "khóa", "キー"],
  providerPreset: ["Provider preset", "Nhà cung cấp mẫu", "プロバイダープリセット"],
  replaceApiKey: [
    "Replace API key (optional)",
    "Thay khóa API (không bắt buộc)",
    "API キーを変更（任意）",
  ],
  apiKey: ["API key", "Khóa API", "API キー"],
  keyNote: [
    "Keys are encrypted at rest and never shown again.",
    "Khóa được mã hóa khi lưu trữ và không bao giờ hiển thị lại.",
    "キーは保存時に暗号化され、二度と表示されません。",
  ],
  removeRunner: ["Remove runner", "Gỡ runner", "ランナーを削除"],
  saveRunner: ["Save runner", "Lưu runner", "ランナーを保存"],
  noTokens: [
    "No active tokens for this agent.",
    "Không có token nào đang hoạt động cho agent này.",
    "このエージェントに有効なトークンはありません。",
  ],
  revoke: ["Revoke", "Thu hồi", "失効"],
  suspendTitle: ["Pause / Suspend agent", "Tạm dừng / Tạm khóa agent", "エージェントを一時停止"],
  suspendBody: [
    "Blocks active sessions until reinstated.",
    "Chặn mọi phiên đang hoạt động cho đến khi được khôi phục.",
    "再開されるまでアクティブなセッションをブロックします。",
  ],
  suspendBtn: ["Suspend agent", "Tạm khóa agent", "エージェントを一時停止"],
  deleteTitle: ["Delete agent", "Xóa agent", "エージェントを削除"],
  deleteBody: [
    "Permanently removes this agent seat from the workspace.",
    "Xóa vĩnh viễn agent này khỏi workspace.",
    "このエージェントをワークスペースから完全に削除します。",
  ],
  deleteBtn: ["Delete agent", "Xóa agent", "エージェントを削除"],
  closeDrawerAria: ["Close agent drawer", "Đóng bảng agent", "エージェントパネルを閉じる"],
  settingsSectionsAria: [
    "Agent settings sections",
    "Các mục cài đặt agent",
    "エージェント設定セクション",
  ],
  cancel: ["Cancel", "Hủy", "キャンセル"],
} as const satisfies Record<string, Triplet>;

export type DrawerCopyKey = keyof typeof DRAWER_COPY;

export const drawerText = (locale: Locale, key: DrawerCopyKey): string =>
  tr(locale, DRAWER_COPY[key]);

export const manageAgentAria = (locale: Locale, name: string): string =>
  tr(locale, [`Manage ${name}`, `Quản lý ${name}`, `${name} を管理`]);

export const deleteTargetAria = (locale: Locale, url: string): string =>
  tr(locale, [`Delete ${url}`, `Xóa ${url}`, `${url} を削除`]);

export function agentKindLabel(locale: Locale, kind?: string | null): string {
  switch (kind) {
    case "personal":
      return drawerText(locale, "kindPersonal");
    case "coding":
      return drawerText(locale, "kindCoding");
    case "byok":
      return drawerText(locale, "kindByok");
    case "starter":
      return drawerText(locale, "kindStarter");
    case "bridge":
      return drawerText(locale, "kindBridge");
    default:
      return drawerText(locale, "kindCustom");
  }
}

export function agentStatusLabel(locale: Locale, status: string): string {
  if (status === "active") return drawerText(locale, "statusActive");
  if (status === "suspended") return drawerText(locale, "statusSuspended");
  if (status === "tripped") return drawerText(locale, "statusTripped");
  return status;
}

export function pushKindLabel(locale: Locale, kind: string): string {
  if (kind === "webhook") return drawerText(locale, "pushWebhook");
  if (kind === "standard_webhooks") return drawerText(locale, "pushStandardWebhooks");
  if (kind === "mcp_event") return drawerText(locale, "pushMcpEvent");
  if (kind === "a2a_push") return drawerText(locale, "pushA2a");
  if (kind === "bot_api") return drawerText(locale, "pushBotApi");
  return kind;
}

export function effectivePushSignatureFormat(
  kind: string,
  format?: string | null,
): "kumiro_v1" | "standard_webhooks" {
  if (kind === "standard_webhooks" || kind === "mcp_event") return "standard_webhooks";
  return format === "standard_webhooks" ? "standard_webhooks" : "kumiro_v1";
}

export function sigFormatBadgeLabel(locale: Locale, kind: string, format?: string | null): string {
  return effectivePushSignatureFormat(kind, format) === "standard_webhooks"
    ? drawerText(locale, "sigBadgeStandard")
    : drawerText(locale, "sigBadgeKumiroV1");
}

export function testPingBtnLabel(locale: Locale, roomName?: string | null): string {
  const base = drawerText(locale, "testPing");
  return roomName ? `${base} (#${roomName})` : base;
}

export function pingSentToRoom(locale: Locale, roomName?: string | null): string {
  if (!roomName) return drawerText(locale, "pingSent");
  return tr(locale, [
    `Test ping sent to #${roomName}.`,
    `Đã gửi tin kiểm tra vào #${roomName}.`,
    `#${roomName} にテストメッセージを送信しました。`,
  ]);
}

export interface ConfirmCopyPayload {
  tone: "warning" | "danger";
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  requireText?: string;
}

export function formatDrawerConfirmCopy(
  kind: "suspend" | "delete" | "revoke" | "removeRoom" | "deletePush" | "runner",
  params: { name: string; tokenName?: string; tokenPrefix?: string; roomName?: string },
  locale: Locale = "en",
): ConfirmCopyPayload {
  const cancelLabel = drawerText(locale, "cancel");
  const { name, tokenName = "", tokenPrefix = "", roomName = "" } = params;
  if (kind === "suspend") {
    return {
      tone: "warning",
      title: tr(locale, ["Suspend agent?", "Tạm khóa agent?", "エージェントを一時停止しますか？"]),
      description: tr(locale, [
        `Suspend ${name}? Active sessions will stop until reinstated.`,
        `Tạm khóa ${name}? Các phiên đang hoạt động sẽ dừng cho đến khi được khôi phục.`,
        `${name} を一時停止しますか？再開するまでアクティブなセッションが停止します。`,
      ]),
      confirmLabel: tr(locale, ["Suspend", "Tạm khóa", "一時停止"]),
      cancelLabel,
    };
  }
  if (kind === "delete") {
    return {
      tone: "danger",
      title: tr(locale, ["Delete agent?", "Xóa agent?", "エージェントを削除しますか？"]),
      description: tr(locale, [
        `Type ${name} to permanently delete this agent.`,
        `Nhập ${name} để xóa vĩnh viễn agent này.`,
        `完全に削除するには ${name} と入力してください。`,
      ]),
      confirmLabel: drawerText(locale, "deleteBtn"),
      cancelLabel,
      requireText: name,
    };
  }
  if (kind === "revoke") {
    return {
      tone: "danger",
      title: tr(locale, ["Revoke token?", "Thu hồi token?", "トークンを失効させますか？"]),
      description: tr(locale, [
        `Revoke "${tokenName}" (${tokenPrefix}…)?`,
        `Thu hồi "${tokenName}" (${tokenPrefix}…)?`,
        `「${tokenName}」（${tokenPrefix}…）を失効させますか？`,
      ]),
      confirmLabel: drawerText(locale, "revoke"),
      cancelLabel,
    };
  }
  if (kind === "removeRoom") {
    return {
      tone: "warning",
      title: tr(locale, [
        "Remove agent from room?",
        "Gỡ agent khỏi phòng?",
        "ルームからエージェントを外しますか？",
      ]),
      description: tr(locale, [
        `Remove ${name} from #${roomName}? It will stop receiving messages from this room.`,
        `Gỡ ${name} khỏi #${roomName}? Agent sẽ ngừng nhận tin nhắn từ phòng này.`,
        `${name} を #${roomName} から外しますか？このルームのメッセージを受信しなくなります。`,
      ]),
      confirmLabel: drawerText(locale, "remove"),
      cancelLabel,
    };
  }
  if (kind === "deletePush") {
    return {
      tone: "danger",
      title: tr(locale, ["Delete push target?", "Xóa đích đẩy?", "プッシュ先を削除しますか？"]),
      description: tr(locale, [
        "Remove this push target? This agent will stop receiving push notifications from it.",
        "Xóa đích đẩy này? Agent sẽ ngừng nhận thông báo đẩy tới địa chỉ này.",
        "このプッシュ先を削除しますか？このエンドポイントへのプッシュ通知が停止します。",
      ]),
      confirmLabel: tr(locale, ["Delete", "Xóa", "削除"]),
      cancelLabel,
    };
  }
  return {
    tone: "danger",
    title: tr(locale, [
      "Remove hosted runner?",
      "Gỡ runner lưu trữ?",
      "ホスト型ランナーを削除しますか？",
    ]),
    description: tr(locale, [
      "Removes the saved BYOK runner configuration for this agent.",
      "Xóa cấu hình BYOK runner đã lưu cho agent này.",
      "このエージェントに保存されている BYOK ランナー設定を削除します。",
    ]),
    confirmLabel: drawerText(locale, "removeRunner"),
    cancelLabel,
  };
}

export function formatConfirmResult(
  kind: "suspend" | "delete" | "revoke" | "removeRoom" | "deletePush" | "runner",
  name: string,
  locale: Locale = "en",
): string {
  if (kind === "suspend")
    return tr(locale, [`Suspended ${name}`, `Đã tạm khóa ${name}`, `${name} を一時停止しました`]);
  if (kind === "delete")
    return tr(locale, [`Deleted ${name}`, `Đã xóa ${name}`, `${name} を削除しました`]);
  if (kind === "revoke")
    return tr(locale, ["Token revoked", "Đã thu hồi token", "トークンを失効させました"]);
  if (kind === "removeRoom")
    return tr(locale, ["Removed from room", "Đã gỡ khỏi phòng", "ルームから外しました"]);
  if (kind === "deletePush")
    return tr(locale, ["Push target deleted", "Đã xóa đích đẩy", "プッシュ先を削除しました"]);
  return tr(locale, ["Runner removed", "Đã gỡ runner", "ランナーを削除しました"]);
}

export const CONNECT_EXTRA = {
  waitingShort: "Waiting||Đang chờ||待機中",
  noteBadge: "Note||Lưu ý||注意",
  harkMode: "Hark mode||Chế độ Hark||Hark モード",
  harkConnMode: "Hark connection mode||Chế độ kết nối Hark||Hark 接続モード",
  closeModal: "Close modal||Đóng hộp thoại||モーダルを閉じる",
  categoriesAria: "Agent connection categories||Danh mục kết nối agent||エージェント接続カテゴリ",
  errIssueInvite:
    "Could not issue invite code.||Không thể tạo mã mời.||招待コードを発行できませんでした。",
  errModelKey:
    "Model and API key are required.||Cần nhập mô hình và khóa API.||モデルと API キーは必須です。",
  errSaveRunner:
    "Could not save hosted runner.||Không thể lưu runner lưu trữ.||ホスト型ランナーを保存できませんでした。",
  errTestPing: "Could not send test ping.||Không thể gửi tin kiểm tra.||テスト送信に失敗しました。",
  rolePreset: "Role preset||Vai trò mẫu||ロールプリセット",
  apiKey: "API key||Khóa API||API キー",
  baseUrl: "Base URL||Base URL||ベース URL",
  model: "Model||Mô hình||モデル",
  monthlyBudget: "Monthly budget (USD)||Ngân sách tháng (USD)||月間予算 (USD)",
  clipboardUnavailable:
    "Clipboard unavailable||Bộ nhớ tạm không khả dụng||クリップボードを使用できません",
  openVscode: "Open in VS Code||Mở trong VS Code||VS Code で開く",
  openCursor: "Open in Cursor||Mở trong Cursor||Cursor で開く",
  joinLinkLabel: "Join link||Liên kết tham gia||参加リンク",
} as const satisfies Record<string, string>;
