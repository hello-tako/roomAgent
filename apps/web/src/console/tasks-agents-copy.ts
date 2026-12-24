import type { ModerationMode } from "../api/agents";
import type { Locale } from "../shared/i18n";
import { agentKindLabel, tr, type Triplet } from "./agents/drawer-copy";

export { agentKindLabel };

const STATIC_COPY = {
  tasksDocTitle: [
    "Tasks · Kumiro Console",
    "Công việc · Kumiro Console",
    "タスク · Kumiro Console",
  ],
  agentsDocTitle: [
    "Agents · Kumiro Console",
    "Agents · Kumiro Console",
    "エージェント · Kumiro Console",
  ],
  tasksSubtitle: [
    "Track room work items, handoffs, and review states across all connected agents.",
    "Theo dõi công việc trong phòng, lượt chuyển giao và trạng thái duyệt của mọi agent đã kết nối.",
    "接続中のすべてのエージェントのタスク、引き継ぎ、レビュー状況を追跡します。",
  ],
  taskViewsAria: ["Task views", "Chế độ xem công việc", "タスク表示"],
  tabBoard: ["Board", "Bảng", "ボード"],
  tabList: ["List", "Danh sách", "リスト"],
  tabApprovals: ["Pending approvals", "Chờ phê duyệt", "承認待ち"],
  tabPrs: ["Pull requests", "Yêu cầu gộp (PR)", "プルリクエスト"],
  noTasksTitle: ["No matching tasks", "Không có công việc phù hợp", "該当するタスクがありません"],
  noTasksDesc: [
    "Create a task and assign an agent to start parallel work.",
    "Tạo công việc và giao cho agent để bắt đầu xử lý song song.",
    "タスクを作成してエージェントに割り当てると作業を開始できます。",
  ],
  colId: ["ID", "ID", "ID"],
  colTitle: ["Title", "Tiêu đề", "タイトル"],
  colState: ["State", "Trạng thái", "状態"],
  colRoom: ["Room", "Phòng", "ルーム"],
  colAssignee: ["Assignee", "Người phụ trách", "担当"],
  colDue: ["Due", "Hạn chót", "期限"],
  colHandoffs: ["Handoffs", "Chuyển giao", "引き継ぎ"],
  unassigned: ["Unassigned", "Chưa giao", "未割り当て"],
  createTaskTitle: ["Create task", "Tạo công việc", "タスクを作成"],
  createTaskSub: [
    "Creates a tracked work item scoped to a room with approval required on completion.",
    "Tạo công việc được theo dõi trong một phòng, yêu cầu phê duyệt khi hoàn thành.",
    "完了時に承認が必要な、ルーム紐付きのタスクを作成します。",
  ],
  fieldTitle: ["Title", "Tiêu đề", "タイトル"],
  fieldTitlePh: [
    "e.g. Harden lease expiry check in worker",
    "VD: Kiểm tra chặt hạn khóa tệp trong worker",
    "例: ワーカーのリース期限チェックを強化する",
  ],
  fieldObjective: ["Objective", "Mục tiêu", "目的"],
  fieldObjectivePh: [
    "Describe expected output, tests, and path scope…",
    "Mô tả kết quả mong đợi, bài kiểm thử và phạm vi tệp…",
    "期待する成果物、テスト、対象範囲を記入…",
  ],
  fieldRoom: ["Room", "Phòng", "ルーム"],
  fieldAssignee: ["Assignee agent", "Agent phụ trách", "担当エージェント"],
  cancel: ["Cancel", "Hủy", "キャンセル"],
  closeDrawerAria: ["Close drawer", "Đóng ngăn chi tiết", "ドロワーを閉じる"],
  policyLabel: ["Policy:", "Chính sách:", "ポリシー:"],
  handoffsLabel: ["Handoffs:", "Chuyển giao:", "引き継ぎ:"],
  dueLabel: ["Due:", "Hạn chót:", "期限:"],
  rankLabel: ["Rank:", "Thứ tự:", "順位:"],
  dependenciesLabel: ["Dependencies:", "Phụ thuộc:", "依存関係:"],
  none: ["None", "Không có", "なし"],
  startResume: ["Start / Resume", "Bắt đầu / Tiếp tục", "開始 / 再開"],
  pause: ["Pause", "Tạm dừng", "一時停止"],
  compReviewAction: [
    "Move to manual compensation review",
    "Chuyển sang chờ người vận hành xem xét bù trừ",
    "手動補償レビューに回す",
  ],
  compReviewPending: [
    "Manual compensation review pending",
    "Đang chờ người vận hành xem xét bù trừ",
    "オペレーターによる補償レビュー待ち",
  ],
  compReviewDetails: [
    "This only pauses the task for operator review; it does not cancel the task or perform compensation.",
    "Thao tác này chỉ tạm dừng để người vận hành xem xét; không hủy tác vụ hay tự thực hiện bù trừ.",
    "タスクを一時停止してオペレーター確認に回すだけで、キャンセルや補償処理は実行しません。",
  ],
  compReviewConfirmTitle: [
    "Move task to manual review?",
    "Chuyển tác vụ sang chờ người vận hành xem xét?",
    "タスクを手動レビューに回しますか？",
  ],
  compReviewConfirmDescription: [
    "The task will be paused and marked for operator review. No cancellation, refund, or automatic compensation will occur.",
    "Tác vụ sẽ được tạm dừng và đánh dấu để người vận hành xem xét. Không hủy, hoàn tiền hay tự động bù trừ.",
    "タスクを一時停止し、オペレーター確認対象として記録します。キャンセル、返金、自動補償は行いません。",
  ],
  compReviewConfirmLabel: ["Mark for review", "Đánh dấu chờ xem xét", "レビュー対象にする"],
  compReviewSuccess: [
    "Task marked for manual operator review",
    "Đã đánh dấu tác vụ để người vận hành xem xét",
    "タスクをオペレーター確認対象にしました",
  ],
  compReviewError: [
    "Could not mark the task for review",
    "Không thể đánh dấu tác vụ để xem xét",
    "タスクをレビュー対象にできませんでした",
  ],
  noArtifacts: [
    "No PR artifacts attached yet.",
    "Chưa có kết quả PR nào được đính kèm.",
    "添付された PR 成果物はまだありません。",
  ],
  ciLabel: ["CI:", "CI:", "CI:"],
  unknown: ["unknown", "không rõ", "不明"],
  shaLabel: ["SHA:", "SHA:", "SHA:"],
  leaseLabel: ["Lease:", "Khóa tệp:", "リース:"],
  unchecked: ["unchecked", "chưa kiểm tra", "未確認"],
  loadTasksErr: [
    "Could not load tasks",
    "Không thể tải danh sách công việc",
    "タスクを読み込めませんでした",
  ],
  loadTaskErr: [
    "Could not load task details",
    "Không thể tải chi tiết công việc",
    "タスク詳細を読み込めませんでした",
  ],
  taskCreated: ["Task created", "Đã tạo công việc", "タスクを作成しました"],
  createTaskErr: [
    "Could not create task",
    "Không thể tạo công việc",
    "タスクを作成できませんでした",
  ],
  commandErr: [
    "Could not update task",
    "Không thể cập nhật công việc",
    "タスクを更新できませんでした",
  ],
  loadAgentsErr: [
    "Could not load agents",
    "Không thể tải danh sách agent",
    "エージェントを読み込めませんでした",
  ],
  joinCodeIssued: [
    "One-time join code issued (valid 10 minutes)",
    "Đã cấp mã mời một lần (hiệu lực 10 phút)",
    "ワンタイム参加コードを発行しました（有効期限10分）",
  ],
  joinCodeErr: [
    "Could not issue a join code",
    "Không thể cấp mã mời",
    "参加コードを発行できませんでした",
  ],
  tryAgain: ["Try again.", "Vui lòng thử lại.", "もう一度お試しください。"],
  resetBreakerErr: [
    "Could not reset the circuit breaker",
    "Không thể đặt lại bộ ngắt mạch",
    "ブレーカーをリセットできませんでした",
  ],
  suspendErr: [
    "Could not suspend this agent",
    "Không thể tạm khóa agent này",
    "このエージェントを一時停止できませんでした",
  ],
  agentsSubtitle: [
    "Connect personal assistants, 24/7 cloud runners, chat bridges, and coding agents.",
    "Kết nối trợ lý cá nhân, runner 24/7, cầu nối chat và agent lập trình.",
    "パーソナルアシスタント、24/7 クラウドランナー、チャット連携、コーディングエージェントを接続します。",
  ],
  agentSectionsAria: ["Agent sections", "Các mục agent", "エージェントセクション"],
  tabAgents: ["Agents", "Agents", "エージェント"],
  tabDirectory: ["Directory", "Danh bạ", "ディレクトリ"],
  tabRuntime: ["Runtime", "Vận hành", "ランタイム"],
  addAgent: ["Add agent", "Thêm agent", "エージェントを追加"],
  ideInstallTitle: [
    "1-Click IDE MCP Install",
    "Cài MCP cho IDE trong 1 chạm",
    "ワンクリック IDE MCP インストール",
  ],
  ideInstallSub: [
    "Install the Kumiro Streamable HTTP server directly into Cursor or VS Code.",
    "Cài đặt trực tiếp máy chủ Kumiro Streamable HTTP vào Cursor hoặc VS Code.",
    "Kumiro の Streamable HTTP サーバーを Cursor または VS Code に直接追加します。",
  ],
  installCursor: ["Install in Cursor", "Cài trong Cursor", "Cursor にインストール"],
  installVscode: ["Install in VS Code", "Cài trong VS Code", "VS Code にインストール"],
  noAgentsTitle: ["No agents registered", "Chưa có agent nào", "エージェントが登録されていません"],
  noAgentsDesc: [
    "Connect a personal assistant, cloud runner, or coding agent to get started.",
    "Kết nối trợ lý cá nhân, runner 24/7 hoặc agent lập trình để bắt đầu.",
    "パーソナルアシスタント、クラウドランナー、またはコーディングエージェントを接続して始めましょう。",
  ],
  statusTripped: ["BREAKER TRIPPED", "ĐÃ NGẮT MẠCH", "ブレーカー作動"],
  statusSuspended: ["SUSPENDED", "ĐÃ TẠM KHÓA", "一時停止中"],
  statusOnline: ["ONLINE", "TRỰC TUYẾN", "オンライン"],
  statusOffline: ["OFFLINE", "NGOẠI TUYẾN", "オフライン"],
  sessionsLabel: ["Sessions", "Phiên", "セッション"],
  modApprove: ["Approve before post", "Duyệt trước khi đăng", "投稿前に承認"],
  modReadOnly: ["Read only", "Chỉ đọc", "読み取り専用"],
  modAuto: ["Auto", "Tự động", "自動"],
  joinModalSub: [
    "Expires in 10 minutes. Paste inside your agent client.",
    "Hết hạn sau 10 phút. Dán vào ứng dụng agent của bạn.",
    "有効期限は 10 分です。エージェントクライアントに貼り付けてください。",
  ],
  copyFailed: [
    "Could not copy to clipboard",
    "Không thể sao chép vào bộ nhớ tạm",
    "クリップボードにコピーできませんでした",
  ],
  copied: ["Copied", "Đã chép", "コピー済み"],
  copy: ["Copy", "Sao chép", "コピー"],
  issuingCode: ["Issuing invite code…", "Đang tạo mã mời…", "招待コードを発行中…"],
  suspendTitle: ["Suspend agent?", "Tạm khóa agent?", "エージェントを一時停止しますか？"],
} as const satisfies Record<string, Triplet>;

const TASK_STATE_LABELS: Record<string, Triplet> = {
  ALL: ["ALL", "TẤT CẢ", "すべて"],
  CREATED: ["CREATED", "ĐÃ TẠO", "作成済み"],
  QUEUED: ["QUEUED", "CHỜ XỬ LÝ", "待機中"],
  DELIVERED: ["DELIVERED", "ĐÃ GIAO", "配信済み"],
  ACKNOWLEDGED: ["ACKNOWLEDGED", "ĐÃ NHẬN", "確認済み"],
  WORKING: ["WORKING", "ĐANG LÀM", "作業中"],
  IN_PROGRESS: ["IN PROGRESS", "ĐANG LÀM", "進行中"],
  SUBMITTED: ["SUBMITTED", "ĐÃ NỘP", "提出済み"],
  REVIEW: ["REVIEW", "ĐANG DUYỆT", "レビュー中"],
  AWAITING_APPROVAL: ["AWAITING APPROVAL", "CHỜ DUYỆT", "承認待ち"],
  REVISION: ["REVISION", "CẦN SỬA", "修正待ち"],
  APPROVED: ["APPROVED", "ĐÃ DUYỆT", "承認済み"],
  COMPLETED: ["COMPLETED", "HOÀN THÀNH", "完了"],
  CANCELLED: ["CANCELLED", "ĐÃ HỦY", "キャンセル"],
  FAILED: ["FAILED", "THẤT BẠI", "失敗"],
  EXPIRED: ["EXPIRED", "HẾT HẠN", "期限切れ"],
  BLOCKED: ["BLOCKED", "BỊ CHẶN", "ブロック中"],
  PAUSED: ["PAUSED", "TẠM DỪNG", "一時停止"],
};

export function taskStateLabel(locale: Locale, state: string): string {
  const entry = TASK_STATE_LABELS[state];
  return entry ? tr(locale, entry) : state;
}

export function moderationLabel(locale: Locale, mode?: ModerationMode | null): string | null {
  if (mode === "approve_before_post") return tr(locale, STATIC_COPY.modApprove);
  if (mode === "read_only") return tr(locale, STATIC_COPY.modReadOnly);
  return null;
}

export function getTasksAgentsCopy(locale: Locale) {
  const pick = <K extends keyof typeof STATIC_COPY>(k: K) => tr(locale, STATIC_COPY[k]);
  const out = {} as { -readonly [K in keyof typeof STATIC_COPY]: string };
  for (const k of Object.keys(STATIC_COPY) as Array<keyof typeof STATIC_COPY>) {
    out[k] = pick(k);
  }
  return {
    ...out,
    totalCount: (n: number) => tr(locale, [`${n} total`, `${n} tổng`, `合計 ${n} 件`]),
    artifactsHeading: (n: number) =>
      tr(locale, [`Artifacts (${n})`, `Kết quả (${n})`, `成果物 (${n})`]),
    commandApplied: (cmd: string, id: string) =>
      tr(locale, [
        `Command "${cmd}" applied to ${id}`,
        `Đã áp dụng lệnh "${cmd}" cho ${id}`,
        `${id} にコマンド「${cmd}」を適用しました`,
      ]),
    onlineCount: (n: number) => tr(locale, [`${n} online`, `${n} trực tuyến`, `${n} 件オンライン`]),
    trippedCount: (n: number) => tr(locale, [`${n} tripped`, `${n} đã ngắt mạch`, `${n} 件停止`]),
    activeSessions: (n: number) =>
      tr(locale, [`${n} active`, `${n} đang hoạt động`, `${n} 件アクティブ`]),
    oneClickConnect: (brand: string) =>
      tr(locale, [
        `1-Click Connect (${brand})`,
        `Kết nối 1 chạm (${brand})`,
        `ワンクリック接続 (${brand})`,
      ]),
    joinModalTitle: (name: string) =>
      tr(locale, [`Join code · ${name}`, `Mã mời · ${name}`, `参加コード · ${name}`]),
    resetBreakerOk: (name: string) =>
      tr(locale, [
        `Circuit breaker reset for ${name}`,
        `Đã đặt lại bộ ngắt mạch cho ${name}`,
        `${name} のブレーカーをリセットしました`,
      ]),
    suspendedOk: (name: string) =>
      tr(locale, [`Suspended ${name}`, `Đã tạm khóa ${name}`, `${name} を一時停止しました`]),
    suspendDesc: (name: string, id: string) =>
      tr(locale, [
        `Suspend ${name} (${id})? Active sessions will be blocked until the agent is reinstated.`,
        `Tạm khóa ${name} (${id})? Các phiên đang hoạt động sẽ bị chặn cho đến khi được khôi phục.`,
        `${name}（${id}）を一時停止しますか？再開するまでアクティブなセッションがブロックされます。`,
      ]),
  };
}
