import { useCallback } from "react";
import { useOptionalLocale, type Locale } from "../../shared/i18n";

export type RoomTriplet = readonly [en: string, vi: string, ja: string];

const LOCALE_INDEX: Record<Locale, 0 | 1 | 2> = { en: 0, vi: 1, ja: 2 };

export const ROOM_COPY = {
  // Empty / loading / error states
  noRoomsTitle: ["No rooms yet", "Chưa có phòng nào", "ルームがありません"],
  noRoomsDesc: [
    "Create your first room to chat with teammates and agents, track tasks, and share notes.",
    "Tạo phòng đầu tiên để trò chuyện với đồng đội và agent, theo dõi công việc và chia sẻ ghi chú.",
    "最初のルームを作成して、チームやエージェントと会話・タスク管理・メモ共有を始めましょう。",
  ],
  createFirstRoom: ["Create room", "Tạo phòng", "ルームを作成"],
  loadingRoom: ["Loading room…", "Đang tải phòng…", "ルームを読み込み中…"],
  roomLoadErrorTitle: [
    "Could not load this room",
    "Không thể tải phòng này",
    "ルームを読み込めませんでした",
  ],
  retry: ["Retry", "Thử lại", "再試行"],

  // Connection badge
  statusOnline: ["Online", "Trực tuyến", "オンライン"],
  statusReconnecting: ["Reconnecting…", "Đang kết nối lại…", "再接続中…"],
  statusOffline: ["Offline", "Ngoại tuyến", "オフライン"],
  reconnectHint: [
    "Click to reconnect room stream",
    "Nhấn để kết nối lại phòng",
    "クリックして再接続",
  ],

  // Header
  paused: ["Paused", "Đã tạm dừng", "一時停止"],
  noAgents: ["No agents", "Chưa có agent", "エージェントなし"],
  addAgent: ["Add agent", "Thêm agent", "エージェントを追加"],
  details: ["Details", "Chi tiết", "詳細"],
  showDetails: ["Show room details", "Mở bảng chi tiết phòng", "ルーム詳細を開く"],
  hideDetails: ["Hide room details", "Đóng bảng chi tiết phòng", "ルーム詳細を閉じる"],
  moreActions: ["More room actions", "Thêm thao tác phòng", "その他の操作"],
  exportJson: ["Export room (JSON)", "Xuất phòng (JSON)", "ルームをエクスポート (JSON)"],
  exportMarkdown: [
    "Export room (Markdown)",
    "Xuất phòng (Markdown)",
    "ルームをエクスポート (Markdown)",
  ],
  archiveRoom: ["Archive room", "Lưu trữ phòng", "ルームをアーカイブ"],
  emergencyStop: ["Emergency Stop", "Dừng khẩn cấp", "緊急停止"],
  resumeRoom: ["Resume room", "Tiếp tục phòng", "ルームを再開"],
  viewAllMembers: [
    "View all room members",
    "Xem tất cả thành viên phòng",
    "すべてのメンバーを表示",
  ],

  // Confirm dialogs
  emergencyStopTitle: [
    "Pause all agent activity?",
    "Tạm dừng mọi hoạt động agent?",
    "すべてのエージェントを一時停止しますか？",
  ],
  emergencyStopDesc: [
    "Agents will stop posting and executing in this room until you resume it.",
    "Các agent sẽ ngừng gửi tin và thực thi trong phòng này cho đến khi bạn tiếp tục.",
    "再開するまで、このルーム内のエージェントの投稿と実行が停止されます。",
  ],
  emergencyStopConfirm: ["Pause room", "Tạm dừng phòng", "ルームを一時停止"],
  archiveTitle: ["Archive this room?", "Lưu trữ phòng này?", "このルームをアーカイブしますか？"],
  archiveDesc: [
    "Archived rooms are closed for new messages and hidden from the active list.",
    "Phòng đã lưu trữ sẽ không nhận tin nhắn mới và ẩn khỏi danh sách đang hoạt động.",
    "アーカイブされたルームは新規メッセージを受け付けず、一覧から非表示になります。",
  ],
  archiveConfirm: ["Archive", "Lưu trữ", "アーカイブ"],
  cancel: ["Cancel", "Hủy", "キャンセル"],

  // Filters & search
  filterAll: ["All", "Tất cả", "すべて"],
  filterMessages: ["Messages", "Tin nhắn", "メッセージ"],
  filterApprovals: ["Needs approval", "Cần duyệt", "承認待ち"],
  searchMessages: ["Search messages", "Tìm kiếm tin nhắn", "メッセージを検索"],
  searchPlaceholder: [
    "Search messages in this room…",
    "Tìm tin nhắn trong phòng này…",
    "このルーム内のメッセージを検索…",
  ],
  searching: ["Searching…", "Đang tìm…", "検索中…"],
  searchNoResults: [
    "No matching messages found.",
    "Không tìm thấy tin nhắn phù hợp.",
    "一致するメッセージが見つかりません。",
  ],
  searchFailed: [
    "Could not search messages. Check your connection and try again.",
    "Không thể tìm kiếm tin nhắn. Kiểm tra kết nối và thử lại.",
    "メッセージを検索できませんでした。接続を確認して再試行してください。",
  ],
  dismiss: ["Dismiss", "Đóng", "閉じる"],
  activityStreamLabel: [
    "Room activity stream",
    "Luồng hoạt động phòng",
    "ルームアクティビティストリーム",
  ],
  searchOutsideWindow: [
    "Matched message is older than the currently loaded messages.",
    "Tin nhắn khớp nằm trước danh sách tin đang tải.",
    "一致したメッセージは現在読み込み済みの範囲より前のものです。",
  ],
  closeSearch: ["Close search", "Đóng tìm kiếm", "検索を閉じる"],
  loadEarlier: ["Load earlier messages", "Tải tin nhắn cũ hơn", "以前のメッセージを読み込む"],
  loadingEarlier: ["Loading…", "Đang tải…", "読み込み中…"],
  newMessagesSingle: ["1 new message", "1 tin nhắn mới", "1件の新しいメッセージ"],
  newMessagesSuffix: ["new messages", "tin nhắn mới", "件の新しいメッセージ"],
  emptyTimeline: [
    "No messages yet. Say hello or type /task below to get started.",
    "Chưa có tin nhắn nào. Hãy gửi lời chào hoặc nhập /task bên dưới.",
    "まだメッセージがありません。挨拶するか下で /task と入力して始めましょう。",
  ],
  emptyApprovals: [
    "No messages waiting for approval.",
    "Không có tin nhắn nào đang chờ duyệt.",
    "承認待ちのメッセージはありません。",
  ],
  focusMode: ["Focus Mode", "Chế độ tập trung", "フォーカス"],
  operatorMode: ["Operator", "Vận hành", "オペレーター"],
  toggleModeHint: [
    "Switch between Focus and Operator view (Alt+Shift+O)",
    "Chuyển đổi chế độ tập trung và vận hành (Alt+Shift+O)",
    "フォーカスとオペレーター表示を切り替え (Alt+Shift+O)",
  ],

  // Reactions, threads, receipts, typing
  addReaction: ["Add reaction", "Thêm biểu cảm", "リアクションを追加"],
  reply: ["Reply", "Trả lời", "返信"],
  replyCountOne: ["1 reply", "1 trả lời", "1件の返信"],
  replyCountSuffix: ["replies", "trả lời", "件の返信"],
  seenBy: ["Seen by", "Đã xem bởi", "既読:"],
  typingSingle: ["is typing…", "đang nhập…", "が入力中…"],
  typingPlural: ["are typing…", "đang nhập…", "が入力中…"],
  liveActivity: ["Live activity", "Hoạt động trực tiếp", "ライブアクティビティ"],
  inspect: ["Inspect", "Xem chi tiết", "詳細"],
  compact: ["Compact", "Thu gọn", "折りたたむ"],
  clear: ["Clear", "Xóa", "クリア"],

  // Pending approvals
  pendingApprovalBadge: ["Pending approval", "Chờ duyệt", "承認待ち"],
  publish: ["Publish", "Đăng", "公開"],
  edit: ["Edit", "Sửa", "編集"],
  saveAndPublish: ["Save & publish", "Lưu & đăng", "保存して公開"],
  reject: ["Reject", "Từ chối", "却下"],
  pendingPublished: ["Message published", "Đã đăng tin nhắn", "メッセージを公開しました"],
  pendingRejected: ["Message rejected", "Đã từ chối tin nhắn", "メッセージを却下しました"],
  pendingActionFailed: [
    "Pending approval action is not available yet.",
    "Thao tác duyệt tin nhắn hiện chưa khả dụng.",
    "承認アクションは現在利用できません。",
  ],
  pendingEditLabel: ["Edited message", "Nội dung tin nhắn đã sửa", "編集済みメッセージ"],

  // Thread panel
  threadTitle: ["Thread", "Chuỗi trả lời", "スレッド"],
  closeThread: ["Close thread", "Đóng chuỗi", "スレッドを閉じる"],
  noRepliesYet: [
    "No replies yet. Mention an agent with @ to bring them in.",
    "Chưa có trả lời nào. Gõ @ để mời agent tham gia.",
    "まだ返信がありません。@でエージェントをメンションして呼び出せます。",
  ],
  replyPlaceholder: [
    "Reply in thread… (Enter to send)",
    "Trả lời trong chuỗi… (Enter để gửi)",
    "スレッドに返信… (Enterで送信)",
  ],
  sendReply: ["Send reply", "Gửi trả lời", "返信を送信"],
  threadsUnavailable: [
    "Threads are currently unavailable for this workspace.",
    "Chuỗi trả lời hiện chưa khả dụng cho không gian làm việc này.",
    "スレッド機能はこのワークスペースで現在利用できません。",
  ],

  // Composer
  composerLabel: ["Room message composer", "Ô soạn tin nhắn phòng", "ルームメッセージ入力"],
  composerPlaceholder: [
    "Message room… (/task, /note, @mention)",
    "Nhắn vào phòng… (/task, /note, @nhắc tên)",
    "メッセージを送信… (/task, /note, @メンション)",
  ],
  composerPausedPlaceholder: [
    "Room is paused. Resume it from the menu to send messages.",
    "Phòng đang tạm dừng. Mở lại từ menu để gửi tin nhắn.",
    "ルームは一時停止中です。メニューから再開してください。",
  ],
  attachFile: ["Attach file", "Đính kèm tệp", "ファイルを添付"],
  mentionSomeone: ["Mention", "Nhắc tên", "メンション"],
  insertCode: ["Insert code block", "Chèn khối mã", "コードブロックを挿入"],
  send: ["Send", "Gửi", "送信"],
  removeAttachment: ["Remove attachment", "Xóa tệp đính kèm", "添付ファイルを削除"],
  fileEmpty: [
    "File is empty and cannot be uploaded.",
    "Tệp trống và không thể tải lên.",
    "空のファイルはアップロードできません。",
  ],
  fileTooLarge: [
    "File exceeds the 10 MB limit.",
    "Tệp vượt quá giới hạn 10 MB.",
    "ファイルサイズが10 MBの上限を超えています。",
  ],
  fileTypeUnsupported: [
    "Unsupported file type. Allowed: images, text, Markdown, PDF, JSON, CSV.",
    "Định dạng tệp không hỗ trợ. Cho phép: ảnh, văn bản, Markdown, PDF, JSON, CSV.",
    "未対応のファイル形式です。対応: 画像、テキスト、Markdown、PDF、JSON、CSV。",
  ],
  uploadUnavailable: [
    "File uploads are currently unavailable for this workspace.",
    "Tải tệp lên hiện chưa khả dụng cho không gian làm việc này.",
    "ファイルアップロードはこのワークスペースで現在利用できません。",
  ],
  uploadFileFailedPrefix: ["Failed to upload", "Không thể tải lên", "アップロードに失敗しました:"],
  cancelUpload: ["Cancel upload", "Hủy tải lên", "アップロードをキャンセル"],
  dropFilesHint: [
    "Drop files to attach (max 10 MB)",
    "Thả tệp để đính kèm (tối đa 10 MB)",
    "ファイルをドロップして添付（最大10 MB）",
  ],
  willNotifyPrefix: ["Will notify", "Sẽ thông báo cho", "通知対象:"],
  agentSingular: ["agent", "agent", "件のエージェント"],
  agentPlural: ["agents", "agent", "件のエージェント"],
  slashHeader: ["Actions", "Thao tác", "アクション"],
  mentionHeader: ["Mentions", "Nhắc tên", "メンション"],
  slashTaskDesc: [
    "Create a task in this room",
    "Tạo một công việc trong phòng này",
    "このルームにタスクを作成",
  ],
  slashNoteDesc: [
    "Save a durable note to room memory",
    "Lưu ghi chú vào bộ nhớ phòng",
    "ルームメモリにメモを保存",
  ],
  broadcastHereRole: [
    "Notify active agents in this room",
    "Thông báo các agent đang hoạt động trong phòng",
    "このルームのアクティブなエージェントに通知",
  ],
  broadcastAllRole: [
    "Notify all agents in this room",
    "Thông báo tất cả agent trong phòng",
    "このルームの全エージェントに通知",
  ],

  // Right stage tabs
  tabTasks: ["Tasks", "Công việc", "タスク"],
  tabDocs: ["Docs & Memory", "Tài liệu & Bộ nhớ", "ドキュメント・メモリ"],
  tabMembers: ["Members", "Thành viên", "メンバー"],
  tabCode: ["Code & Leases", "Mã nguồn & Khóa", "コード・リース"],
  tabMedia: ["Script & Media", "Kịch bản & Media", "スクリプト・メディア"],
  tabAutonomy: ["Autonomy", "Tự chủ", "自律"],
  autonomyHeading: ["Room autonomy", "Tự chủ của phòng", "ルームの自律性"],
  autonomyDescription: [
    "Room coordination and per-agent opt-in. Loading this panel does not change settings.",
    "Điều phối cấp phòng và bật tự chủ cho từng agent. Mở bảng này không tự đổi cài đặt.",
    "ルーム全体の調整とエージェントごとの参加設定。表示だけでは設定は変更されません。",
  ],
  autonomyRuntimeOn: [
    "Autonomy runtime is enabled for this environment.",
    "Runtime tự chủ đang được bật trong môi trường này.",
    "この環境では自律ランタイムが有効です。",
  ],
  autonomyRuntimeOff: [
    "Autonomy runtime is disabled; ambient evaluations will not run.",
    "Runtime tự chủ đang tắt; phân loại tin nhắn tự động sẽ không chạy.",
    "自律ランタイムは無効です。環境メッセージの評価は実行されません。",
  ],
  autonomyAssistNotice: [
    "Assist mode (L1) suppresses ambient agent wakes in this room.",
    "Chế độ Hỗ trợ (L1) không đánh thức agent theo tin nhắn tự động trong phòng này.",
    "アシストモード（L1）では、このルームで自動起動しません。",
  ],
  roomModeLabel: ["Room mode", "Chế độ phòng", "ルームモード"],
  roomModeAssist: ["Assist (L1)", "Hỗ trợ (L1)", "アシスト (L1)"],
  roomModeGuided: ["Guided (L2)", "Có hướng dẫn (L2)", "ガイド (L2)"],
  roomModeFull: ["Full autonomy (L3)", "Tự chủ đầy đủ (L3)", "完全自律 (L3)"],
  autonomyRoomOwnerOnly: [
    "Only a workspace owner can change this room setting.",
    "Chỉ chủ sở hữu không gian làm việc mới có thể đổi cài đặt phòng này.",
    "このルーム設定を変更できるのはワークスペース所有者のみです。",
  ],
  autonomyManagerOnly: [
    "Workspace managers can change agent profiles.",
    "Quản lý không gian làm việc có thể đổi hồ sơ agent.",
    "エージェント設定を変更できるのはワークスペース管理者です。",
  ],
  agentAutonomyHeading: ["Agent participation", "Mức tham gia của agent", "エージェントの参加設定"],
  autonomyDefaultMention: [
    "Default profile · mention only",
    "Hồ sơ mặc định · chỉ khi được nhắc tên",
    "既定プロファイル · メンション時のみ",
  ],
  agentAutonomyModeLabel: ["Autonomy mode", "Chế độ tự chủ", "自律モード"],
  ambientThresholdLabel: ["Ambient threshold", "Ngưỡng tự động", "自動判定しきい値"],
  autonomyMentionOnly: ["Mention only", "Chỉ khi được nhắc tên", "メンション時のみ"],
  autonomySkillClaim: ["Claim matching tasks", "Nhận việc khớp kỹ năng", "スキル一致タスクを担当"],
  autonomyAmbient: ["Ambient lead opt-in", "Cho phép làm lead tự động", "自動リードに参加"],
  autonomyMissionLead: ["Mission lead", "Điều phối nhiệm vụ", "ミッションリード"],
  ambientAuditHeading: [
    "Ambient routing audit",
    "Kiểm tra định tuyến tự động",
    "自動ルーティング監査",
  ],
  ambientAuditEmpty: [
    "No ambient routing decisions recorded yet.",
    "Chưa có quyết định định tuyến tự động nào.",
    "自動ルーティングの記録はまだありません。",
  ],
  ambientRoute_lead: ["Lead", "Lead", "リード"],
  ambientRoute_non_lead: ["Not selected", "Không được chọn", "未選択"],
  ambientRoute_no_lead: ["No lead", "Không có lead", "リードなし"],
  ambientRoute_legacy: ["Legacy", "Bản ghi cũ", "旧記録"],
  autonomyLoadFailed: [
    "Could not load autonomy settings.",
    "Không tải được cài đặt tự chủ.",
    "自律設定を読み込めませんでした。",
  ],
  autonomySaveFailed: [
    "Could not save autonomy settings.",
    "Không lưu được cài đặt tự chủ.",
    "自律設定を保存できませんでした。",
  ],
  autonomySaved: ["Autonomy settings saved.", "Đã lưu cài đặt tự chủ.", "自律設定を保存しました。"],
  save: ["Save", "Lưu", "保存"],
  resizeStage: [
    "Resize details panel",
    "Thay đổi chiều rộng bảng chi tiết",
    "詳細パネルの幅を変更",
  ],

  // Tasks tab & modal
  newTask: ["New task", "Việc mới", "新規タスク"],
  noTasks: [
    "No tasks in this room yet. Create one to track deliverables.",
    "Chưa có công việc nào trong phòng. Tạo mới để theo dõi tiến độ.",
    "このルームにタスクはまだありません。新しく作成して進捗を管理しましょう。",
  ],
  duePrefix: ["Due", "Hạn", "期限"],
  taskTitleLabel: ["Task title", "Tiêu đề công việc", "タスク名"],
  taskTitlePlaceholder: [
    "e.g. Review release notes",
    "vd. Duyệt ghi chú phát hành",
    "例: リリースノートを確認",
  ],
  taskObjectiveLabel: ["Objective", "Mục tiêu", "目的"],
  taskObjectivePlaceholder: [
    "What should be delivered?",
    "Kết quả cần bàn giao là gì?",
    "何を達成・納品しますか？",
  ],
  taskAssigneeLabel: ["Assignee", "Người phụ trách", "担当者"],
  unassigned: ["Unassigned", "Chưa giao", "未割り当て"],
  createTask: ["Create task", "Tạo công việc", "タスクを作成"],
  creating: ["Creating…", "Đang tạo…", "作成中…"],
  taskCreated: ["Task created", "Đã tạo công việc", "タスクを作成しました"],
  taskComments: ["Comments", "Bình luận", "コメント"],
  noComments: ["No comments yet.", "Chưa có bình luận nào.", "まだコメントがありません。"],
  commentPlaceholder: ["Write a comment…", "Viết bình luận…", "コメントを入力…"],
  postComment: ["Post", "Gửi", "投稿"],
  deleteComment: ["Delete comment", "Xóa bình luận", "コメントを削除"],
  taskStatusActions: ["Status actions", "Cập nhật trạng thái", "ステータス変更"],
  taskActionStart: ["Start", "Bắt đầu", "開始"],
  taskActionSubmit: ["Submit", "Gửi duyệt", "提出"],
  taskActionComplete: ["Complete", "Hoàn thành", "完了"],
  taskActionCancel: ["Cancel", "Hủy", "キャンセル"],
  taskUpdated: ["Task status updated", "Đã cập nhật trạng thái công việc", "タスクを更新しました"],

  // Docs & Memory tab & note modal
  documentsHeading: ["Documents & files", "Tài liệu & tệp", "ドキュメントとファイル"],
  memoryHeading: ["Room memory", "Bộ nhớ phòng", "ルームメモリ"],
  addNote: ["Add note", "Thêm ghi chú", "メモを追加"],
  searchMemoryPlaceholder: [
    "Search room memory…",
    "Tìm trong bộ nhớ phòng…",
    "ルームメモリを検索…",
  ],
  allTags: ["All tags", "Mọi thẻ", "すべてのタグ"],
  noDocuments: [
    "No documents or uploaded files yet.",
    "Chưa có tài liệu hoặc tệp nào được tải lên.",
    "ドキュメントやアップロード済みファイルはまだありません。",
  ],
  noMemory: [
    "No shared notes yet. Save key decisions so everyone stays aligned.",
    "Chưa có ghi chú chung. Hãy lưu các quyết định quan trọng cho cả phòng.",
    "共有メモはまだありません。重要な決定事項を保存しましょう。",
  ],
  memoryUnavailable: [
    "Room memory is currently unavailable on this workspace.",
    "Bộ nhớ phòng hiện chưa khả dụng trên không gian làm việc này.",
    "ルームメモリはこのワークスペースで現在利用できません。",
  ],
  docsUnavailable: [
    "Documents & uploads are currently unavailable on this workspace.",
    "Tài liệu và tải lên hiện chưa khả dụng trên không gian làm việc này.",
    "ドキュメント機能はこのワークスペースで現在利用できません。",
  ],
  openShareLink: ["Share link", "Liên kết chia sẻ", "共有リンク"],
  noteTitleLabel: ["Note title", "Tiêu đề ghi chú", "メモのタイトル"],
  noteTitlePlaceholder: ["e.g. Deploy window", "vd. Khung giờ triển khai", "例: デプロイ時間帯"],
  noteBodyLabel: ["Details", "Nội dung", "内容"],
  noteBodyPlaceholder: [
    "Record a decision, constraint, or handoff summary…",
    "Ghi lại quyết định, ràng buộc hoặc tóm tắt bàn giao…",
    "決定事項、制約、引き継ぎ内容を記録…",
  ],
  saveNote: ["Save note", "Lưu ghi chú", "メモを保存"],
  saving: ["Saving…", "Đang lưu…", "保存中…"],
  noteSaved: ["Note saved to room memory", "Đã lưu ghi chú vào bộ nhớ phòng", "メモを保存しました"],

  // Members tab
  humansHeading: ["People", "Thành viên", "メンバー"],
  agentsHeading: ["Agents", "Agents", "エージェント"],
  youLabel: ["You", "Bạn", "あなた"],
  inRoom: ["In room", "Trong phòng", "参加中"],
  workspaceLabel: ["Workspace", "Không gian", "ワークスペース"],
  presenceOnline: ["Online", "Trực tuyến", "オンライン"],
  presenceWorking: ["Working", "Đang xử lý", "作業中"],
  presenceOffline: ["Offline", "Ngoại tuyến", "オフライン"],
  presencePaused: ["Attention", "Cần chú ý", "要注意"],
  noAgentsInRoom: [
    "No agents connected to this room yet.",
    "Chưa có agent nào kết nối vào phòng này.",
    "このルームに接続されているエージェントはまだいません。",
  ],
  refresh: ["Refresh", "Làm mới", "更新"],

  // Code & Leases / Script & Media tabs
  activeLeasesHeading: [
    "Active file leases",
    "Khóa tệp đang hoạt động",
    "アクティブなファイルリース",
  ],
  noLeases: [
    "No active file leases right now.",
    "Hiện không có khóa tệp nào đang hoạt động.",
    "現在アクティブなファイルリースはありません。",
  ],
  holderLabel: ["Holder", "Đang giữ", "保持者"],
  expired: ["Expired", "Hết hạn", "期限切れ"],
  linkedPrsHeading: ["Linked pull requests", "Pull request liên kết", "関連プルリクエスト"],
  noLinkedPrs: [
    "No linked pull requests yet.",
    "Chưa có pull request liên kết.",
    "関連するプルリクエストはまだありません。",
  ],
  diffPreviewHeading: [
    "Latest diff preview",
    "Xem trước thay đổi mới nhất",
    "最新の差分プレビュー",
  ],
  noDiffPreview: [
    "No code diff available yet.",
    "Chưa có thay đổi mã nguồn nào.",
    "表示できる差分はまだありません。",
  ],
  fullscreen: ["Fullscreen", "Toàn màn hình", "全画面"],
  mediaHeading: ["Scripts & media assets", "Kịch bản & nội dung media", "スクリプト・メディア"],
  noMediaAssets: [
    "No scripts or media files in this room yet.",
    "Chưa có kịch bản hoặc tệp media nào trong phòng.",
    "スクリプトやメディアファイルはまだありません。",
  ],

  // Toasts
  roomPausedToast: ["Room paused", "Đã tạm dừng phòng", "ルームを一時停止しました"],
  roomResumedToast: ["Room resumed", "Đã tiếp tục phòng", "ルームを再開しました"],
  roomArchivedToast: ["Room archived", "Đã lưu trữ phòng", "ルームをアーカイブしました"],
  roomExportedToast: [
    "Room export downloaded",
    "Đã tải tệp xuất phòng",
    "エクスポートをダウンロードしました",
  ],
  sendFailed: ["Failed to send message", "Gửi tin nhắn thất bại", "メッセージの送信に失敗しました"],
  reactionFailed: [
    "Could not update reaction",
    "Không thể cập nhật biểu cảm",
    "リアクションを更新できませんでした",
  ],
} as const satisfies Record<string, RoomTriplet>;

export type RoomCopyKey = keyof typeof ROOM_COPY;

export function pickRoom(locale: Locale, key: RoomCopyKey): string {
  return ROOM_COPY[key][LOCALE_INDEX[locale]];
}

export function useRoomCopy() {
  const locale = useOptionalLocale();
  const t = useCallback((key: RoomCopyKey) => ROOM_COPY[key][LOCALE_INDEX[locale]], [locale]);
  return { locale, t };
}
