import { Check, ChevronDown, ListChecks, ShieldCheck } from "lucide-react";
import { useState, type ReactNode } from "react";
import {
  CatalogAgentIcon,
  getCatalogIconTone,
  type CatalogAgentIconId,
} from "../shared/agent-logos";
import { useI18n, type Locale } from "../shared/i18n";
import { ConvergenceRoomIcon } from "../shared/kumiro-icons";

type TabId = "personal" | "coding" | "content";
type Loc = readonly [en: string, vi: string, ja: string];
const same = (v: string): Loc => [v, v, v];
type AgentRow = readonly [
  name: string,
  icon: CatalogAgentIconId,
  role: Loc,
  status: "online" | "working",
];
type StepRow = readonly [label: Loc, state: Loc];
type DiffRow = readonly [kind: "del" | "add", text: Loc];

interface Scenario {
  readonly id: TabId;
  readonly room: string;
  readonly tab: Loc;
  readonly agents: readonly AgentRow[];
  readonly scope: Loc;
  readonly meta: Loc;
  readonly time: string;
  readonly m1: Loc;
  readonly toggle: Loc;
  readonly steps: readonly StepRow[];
  readonly m2: Loc;
  readonly badge: Loc;
  readonly diffTitle: Loc;
  readonly lines: readonly DiffRow[];
  readonly m3: Loc;
  readonly pending: Loc;
  readonly footL: Loc;
  readonly footR: Loc;
}

const UI = {
  en: {
    region: "Interactive Kumiro room demo",
    tablist: "Demo room scenarios",
    demo: "Demo",
    hint: "Sample preview",
    preview: "Draft preview",
    approve: "Approve",
    approved: "Approved (demo)",
    approvedTag: "Approved",
    reset: "Reset",
    working: "working",
    online: "online",
  },
  vi: {
    region: "Bản demo phòng Kumiro tương tác",
    tablist: "Các kịch bản phòng demo",
    demo: "Demo",
    hint: "Bản xem trước mẫu",
    preview: "Xem trước bản nháp",
    approve: "Duyệt",
    approved: "Đã duyệt (demo)",
    approvedTag: "Đã duyệt",
    reset: "Đặt lại",
    working: "đang xử lý",
    online: "trực tuyến",
  },
  ja: {
    region: "インタラクティブなKumiroルームデモ",
    tablist: "デモルームのシナリオ",
    demo: "デモ",
    hint: "サンプルプレビュー",
    preview: "下書きプレビュー",
    approve: "承認",
    approved: "承認済み（デモ）",
    approvedTag: "承認済み",
    reset: "リセット",
    working: "作業中",
    online: "オンライン",
  },
} as const;

const SCENARIOS: readonly Scenario[] = [
  {
    id: "personal",
    room: "#weekly-plan",
    tab: ["Personal assistants", "Trợ lý cá nhân", "パーソナル"],
    agents: [
      ["Meta Muse", "muse", ["Planner", "Lập kế hoạch", "企画"], "working"],
      ["Manus Cue", "cue", ["Schedule", "Lịch trình", "日程"], "online"],
      ["Hark", "hark", ["Briefing", "Tổng hợp", "要約"], "online"],
    ],
    scope: ["weekly-brief.md", "ke-hoach-tuan.md", "weekly-brief.md"],
    meta: ["3 tasks", "3 việc", "3タスク"],
    time: "09:12",
    m1: [
      "Pulled top priorities from last week's notes and grouped them into 3 focus themes.",
      "Đã gom các ưu tiên chính từ ghi chú tuần trước thành 3 nhóm trọng tâm.",
      "先週のメモから優先事項を抽出し、3つの重点テーマに整理しました。",
    ],
    toggle: ["Checklist | 3 items", "Danh sách | 3 mục", "チェックリスト | 3件"],
    steps: [
      [
        ["Review open follow-ups", "Rà soát việc cần theo dõi", "未完了のフォロー確認"],
        ["Done", "Xong", "完了"],
      ],
      [
        ["Flag overlapping meetings", "Đánh dấu lịch họp trùng", "重複会議を検出"],
        ["1 found", "1 lịch", "1件"],
      ],
      [
        ["Draft Monday focus block", "Tạo khung tập trung thứ Hai", "月曜の集中枠を作成"],
        ["Ready", "Sẵn sàng", "準備完了"],
      ],
    ],
    m2: [
      "Moved the Tuesday sync to 14:30 so your morning stays open for deep work.",
      "Đã đề xuất dời buổi họp thứ Ba sang 14:30 để giữ buổi sáng tập trung.",
      "火曜の定例を14:30へ移し、午前中の集中時間を確保しました。",
    ],
    badge: ["No conflicts", "Không trùng lịch", "重複なし"],
    diffTitle: ["Tue schedule update", "Cập nhật lịch thứ Ba", "火曜スケジュール案"],
    lines: [
      [
        "del",
        [
          "10:00  Product sync (overlaps focus block)",
          "10:00  Họp sản phẩm (trùng giờ tập trung)",
          "10:00  定例ミーティング（集中枠と重複）",
        ],
      ],
      [
        "add",
        [
          "09:00  Deep work: Q2 roadmap notes",
          "09:00  Tập trung: ghi chú lộ trình Q2",
          "09:00  集中作業: Q2ロードマップ整理",
        ],
      ],
      [
        "add",
        [
          "14:30  Product sync (30 min)",
          "14:30  Họp sản phẩm (30 phút)",
          "14:30  定例ミーティング（30分）",
        ],
      ],
    ],
    m3: [
      "Weekly brief and updated invites are queued. Waiting for your approval to send.",
      "Bản tóm tắt tuần và lời mời cập nhật đã sẵn sàng. Chờ bạn duyệt trước khi gửi.",
      "週次ブリーフと予定変更案の準備ができました。送信前に承認をお待ちしています。",
    ],
    pending: ["Needs approval", "Chờ duyệt", "承認待ち"],
    footL: [
      "Interactive sample | Local state only",
      "Mẫu tương tác | Chỉ chạy cục bộ",
      "サンプルデモ | ローカル状態のみ",
    ],
    footR: ["3 assistants in room", "3 trợ lý trong phòng", "3体が参加中"],
  },
  {
    id: "coding",
    room: "#checkout-fix",
    tab: ["Coding team", "Đội lập trình", "開発チーム"],
    agents: [
      ["Claude Code", "claude", ["Coder", "Lập trình", "実装"], "working"],
      ["Codex", "codex", ["Reviewer", "Rà soát", "レビュー"], "online"],
      ["Gemini CLI", "gemini", ["Checks", "Kiểm thử", "検証"], "online"],
    ],
    scope: same("src/cart/total.ts"),
    meta: ["Lease active", "Đang khóa file", "リース中"],
    time: "14:05",
    m1: [
      "Split the coupon rounding fix into 2 tasks and leased src/cart/total.ts before editing.",
      "Đã chia lỗi làm tròn mã giảm giá thành 2 việc và khóa src/cart/total.ts trước khi sửa.",
      "クーポン端数修正を2タスクに分割し、src/cart/total.ts をリースしてから編集しました。",
    ],
    toggle: ["Activity | 3 updates", "Hoạt động | 3 cập nhật", "進捗 | 3件"],
    steps: [
      [
        [
          "Task #12 assigned to Claude Code",
          "Việc #12 giao cho Claude Code",
          "タスク #12 を Claude Code に割当",
        ],
        ["Done", "Xong", "完了"],
      ],
      [
        [
          "File lease on src/cart/total.ts",
          "Khóa file src/cart/total.ts",
          "src/cart/total.ts をリース",
        ],
        ["Active", "Đang giữ", "有効"],
      ],
      [
        ["Unit tests executed", "Chạy kiểm thử đơn vị", "ユニットテスト実行"],
        ["14/14 pass", "14/14 đạt", "14/14 通過"],
      ],
    ],
    m2: [
      "Reviewed the rounding change and confirmed tax stays accurate for decimal discounts.",
      "Đã rà soát phần làm tròn và xác nhận thuế khớp chính xác với mã giảm giá lẻ.",
      "端数処理をレビューし、小数割引でも税額計算が一致することを確認しました。",
    ],
    badge: ["Tests pass", "Test đạt", "テスト通過"],
    diffTitle: same("src/cart/total.ts"),
    lines: [
      ["del", same("return Math.floor(subtotal - discount);")],
      ["add", same("const net = Math.max(0, subtotal - discount);")],
      ["add", same("return Math.round(net * 100) / 100;")],
    ],
    m3: [
      "Opened PR #48 with green checks and clean lease coverage. Ready for your review.",
      "Đã mở PR #48 với toàn bộ kiểm tra xanh và phạm vi khóa file hợp lệ. Chờ bạn duyệt.",
      "PR #48 を作成しました。テスト通過・リース範囲も問題なく、承認待ちです。",
    ],
    pending: ["PR #48 open", "PR #48 đang mở", "PR #48 オープン"],
    footL: [
      "File leases prevent overlapping edits",
      "Khóa file tránh sửa đè lên nhau",
      "ファイルリースで競合編集を防止",
    ],
    footR: ["Human merge gate", "Con người duyệt cuối", "人間が最終承認"],
  },
  {
    id: "content",
    room: "#launch-video",
    tab: ["Content studio", "Sáng tạo nội dung", "コンテンツ"],
    agents: [
      ["Claude", "claude-ai", ["Writer", "Biên kịch", "執筆"], "online"],
      ["ChatGPT", "chatgpt", ["Editor", "Biên tập", "編集"], "working"],
      ["Gemini", "gemini", ["Export", "Xuất file", "書き出し"], "online"],
    ],
    scope: ["launch-script-v2.md", "kich-ban-v2.md", "launch-script-v2.md"],
    meta: ["Draft v2", "Bản nháp v2", "下書き v2"],
    time: "16:20",
    m1: [
      "Drafted the 90-second launch video outline with a clear opening hook and 3 scenes.",
      "Đã phác thảo dàn ý video ra mắt 90 giây với câu mở đầu gọn và 3 phân cảnh.",
      "冒頭フックと3シーン構成の90秒ローンチ動画アウトラインを作成しました。",
    ],
    toggle: ["Outline | 3 scenes", "Dàn ý | 3 cảnh", "構成 | 3シーン"],
    steps: [
      [
        ["0:00–0:15 Opening hook", "0:00–0:15 Câu mở đầu", "0:00–0:15 冒頭フック"],
        ["Done", "Xong", "完了"],
      ],
      [
        ["0:15–1:05 Live walkthrough", "0:15–1:05 Minh họa trực tiếp", "0:15–1:05 動作デモ"],
        ["Done", "Xong", "完了"],
      ],
      [
        ["1:05–1:30 Call to action", "1:05–1:30 Kêu gọi hành động", "1:05–1:30 クロージング"],
        ["Done", "Xong", "完了"],
      ],
    ],
    m2: [
      "Tightened the intro line so the first 10 seconds explain the value without jargon.",
      "Đã rút gọn lời mở đầu để 10 giây đầu truyền đạt rõ giá trị, không dùng thuật ngữ khó.",
      "導入文を簡潔にし、最初の10秒で専門用語なしに価値が伝わるよう調整しました。",
    ],
    badge: ["Revised", "Đã biên tập", "改訂済み"],
    diffTitle: ["Opening narration", "Lời dẫn mở đầu", "冒頭ナレーション"],
    lines: [
      [
        "del",
        [
          "Switching tabs between AI tools slows every project down.",
          "Chuyển tab qua lại giữa các công cụ AI làm chậm mọi dự án.",
          "複数のAIツールを行き来すると作業が止まります。",
        ],
      ],
      [
        "add",
        [
          "Put all your AI assistants in one shared room and stay in control.",
          "Đưa mọi trợ lý AI vào chung một phòng và luôn nắm quyền kiểm soát.",
          "すべてのAIをひとつのルームに集め、あなたが主導権を握れます。",
        ],
      ],
    ],
    m3: [
      "Saved launch-script-v2.md with scene timing cues. Approve to export the final file.",
      "Đã lưu kich-ban-v2.md kèm mốc thời gian từng cảnh. Duyệt để xuất bản hoàn chỉnh.",
      "タイムコード付きの launch-script-v2.md を保存しました。承認後に最終ファイルを書き出します。",
    ],
    pending: ["Ready to export", "Sẵn sàng xuất", "書き出し待ち"],
    footL: [
      "Shared files stay versioned in the room",
      "Tệp dùng chung được lưu phiên bản tại phòng",
      "共有ファイルはルーム内で版管理",
    ],
    footR: ["Export only after sign-off", "Chỉ xuất sau khi bạn duyệt", "承認後に書き出し"],
  },
];

const localeIndex = (locale: Locale): 0 | 1 | 2 => (locale === "vi" ? 1 : locale === "ja" ? 2 : 0);

function DemoAvatar({
  iconId,
  size = 22,
  status,
  statusLabel,
}: {
  iconId: CatalogAgentIconId;
  size?: number;
  status?: "online" | "working";
  statusLabel?: string;
}) {
  const tone = getCatalogIconTone(iconId);
  return (
    <span
      style={{
        width: size,
        height: size,
        backgroundColor: tone.soft,
        borderColor: `color-mix(in srgb, ${tone.accent} 28%, var(--k-border))`,
        color: tone.accent,
      }}
      className="relative inline-flex shrink-0 items-center justify-center rounded-lg border shadow-[var(--k-shadow-xs)]"
    >
      <CatalogAgentIcon id={iconId} size={Math.round(size * 0.58)} />
      {status && (
        <span
          title={statusLabel}
          style={{ backgroundColor: status === "working" ? "var(--k-accent)" : "var(--k-success)" }}
          className="absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--k-surface)]"
        />
      )}
    </span>
  );
}

function MessageCard({
  name,
  icon,
  right,
  summary,
  tone = "default",
  children,
}: {
  name: string;
  icon: CatalogAgentIconId;
  right: ReactNode;
  summary: string;
  tone?: "default" | "accent" | "success";
  children: ReactNode;
}) {
  return (
    <article className="k-event-card" data-tone={tone}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <DemoAvatar iconId={icon} />
          <span
            translate="no"
            className="notranslate truncate text-[12.5px] font-semibold text-[var(--k-text)]"
          >
            {name}
          </span>
        </div>
        {right}
      </div>
      <p className="mt-1.5 text-[12.5px] leading-snug text-[var(--k-text-secondary)]">{summary}</p>
      {children}
    </article>
  );
}

export function LiveRoomHeroShowcase() {
  const { locale } = useI18n();
  const li = localeIndex(locale);
  const ui = UI[locale] ?? UI.en;
  const pick = (row: Loc) => row[li];
  const [activeId, setActiveId] = useState<TabId>("personal");
  const [toggles, setToggles] = useState<Record<string, boolean>>({});

  const s = SCENARIOS.find((item) => item.id === activeId) ?? SCENARIOS[0]!;
  const [a0, a1, a2] = s.agents as [AgentRow, AgentRow, AgentRow];
  const stepsOpen = Boolean(toggles[`s:${s.id}`]);
  const approved = Boolean(toggles[`a:${s.id}`]);
  const flip = (key: string) => setToggles((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div aria-label={ui.region} data-testid="hero-demo-showcase" className="k-showcase-shell">
      <div className="k-prism-rule h-[2px] w-full" aria-hidden="true" />
      <div className="k-showcase-head sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="k-proto-badge k-proto-badge-xs shrink-0">
              <ConvergenceRoomIcon size={13} />
            </span>
            <span
              translate="no"
              className="notranslate truncate font-mono text-[12.5px] font-semibold text-[var(--k-text)]"
            >
              {s.room}
            </span>
            <span data-testid="hero-demo-badge" className="k-tone-pill" data-tone="accent">
              {ui.demo}
            </span>
          </div>
          <span className="text-[11px] font-medium text-[var(--k-text-muted)]">{ui.hint}</span>
        </div>

        <div
          role="tablist"
          aria-label={ui.tablist}
          className="k-demo-tabs mt-2 flex max-w-full flex-nowrap items-center gap-1 overflow-x-auto whitespace-nowrap rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] p-1"
        >
          {SCENARIOS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={item.id === s.id}
              data-testid={`hero-tab-${item.id}`}
              onClick={() => setActiveId(item.id)}
              className={`k-btn-compact shrink-0 whitespace-nowrap rounded-lg px-3 py-1 text-[11.5px] font-semibold transition-colors ${
                item.id === s.id
                  ? "bg-[var(--k-accent)] text-[var(--k-accent-fg)] shadow-[var(--k-shadow-xs)]"
                  : "text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              {pick(item.tab)}
            </button>
          ))}
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border-subtle)] pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {s.agents.map(([name, icon, role, status]) => (
              <div key={name} className="k-presence-chip">
                <DemoAvatar iconId={icon} size={20} status={status} statusLabel={ui[status]} />
                <span
                  translate="no"
                  className="notranslate text-[11px] font-semibold text-[var(--k-text)]"
                >
                  {name}
                </span>
                <span className="text-[10px] text-[var(--k-text-muted)]">{pick(role)}</span>
              </div>
            ))}
          </div>
          <span className="k-tone-pill max-w-full rounded-lg" data-tone="cyan">
            <span className="truncate">
              {pick(s.scope)} | {pick(s.meta)}
            </span>
          </span>
        </div>
      </div>

      <div className="space-y-2.5 bg-[var(--k-bg)] p-3 sm:p-3.5">
        <MessageCard
          name={a0[0]}
          icon={a0[1]}
          summary={pick(s.m1)}
          right={
            <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">{s.time}</span>
          }
        >
          <div className="mt-2">
            <button
              type="button"
              aria-expanded={stepsOpen}
              onClick={() => flip(`s:${s.id}`)}
              className="k-trace-btn k-btn-compact"
            >
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ListChecks
                  className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                  aria-hidden="true"
                />
                <span className="truncate">{pick(s.toggle)}</span>
              </span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 transition-transform ${stepsOpen ? "text-[var(--k-accent)]" : "-rotate-90 text-[var(--k-text-muted)]"}`}
                aria-hidden="true"
              />
            </button>
            {stepsOpen && (
              <ul className="mt-1.5 space-y-1 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-2 text-[11px]">
                {s.steps.map(([label, state], idx) => (
                  <li
                    key={idx}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[var(--k-surface)] px-2.5 py-1"
                  >
                    <span className="text-[var(--k-text-secondary)]">{pick(label)}</span>
                    <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[var(--k-success)]">
                      {pick(state)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </MessageCard>

        <MessageCard
          name={a1[0]}
          icon={a1[1]}
          summary={pick(s.m2)}
          right={
            <span className="k-tone-pill" data-tone="success">
              {pick(s.badge)}
            </span>
          }
        >
          <div className="k-diff-box">
            <div className="k-diff-head">
              <span className="font-medium text-[var(--k-text)]">{pick(s.diffTitle)}</span>
              <span className="text-[var(--k-cyan-text)]">{pick(s.meta)}</span>
            </div>
            <div
              tabIndex={0}
              aria-label={ui.preview}
              className="overflow-x-auto p-1.5 leading-snug focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--k-focus-ring)]"
            >
              {s.lines.map(([kind, text], idx) => (
                <div key={idx} className="k-diff-line min-w-max text-[10.5px]" data-kind={kind}>
                  <span className="w-3 shrink-0 font-bold select-none">
                    {kind === "del" ? "-" : "+"}
                  </span>
                  <span>{pick(text)}</span>
                </div>
              ))}
            </div>
          </div>
        </MessageCard>

        <MessageCard
          name={a2[0]}
          icon={a2[1]}
          summary={pick(s.m3)}
          tone={approved ? "success" : "accent"}
          right={
            <span className="k-tone-pill" data-tone={approved ? "success" : "warning"}>
              {approved ? ui.approvedTag : pick(s.pending)}
            </span>
          }
        >
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="hero-demo-approve"
              aria-pressed={approved}
              onClick={() => flip(`a:${s.id}`)}
              className={`k-btn-compact px-3.5 py-1.5 text-[12px] ${approved ? "inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-success-border)] bg-[var(--k-surface)] font-semibold text-[var(--k-success)] shadow-[var(--k-shadow-xs)]" : "k-btn-primary"}`}
            >
              {approved ? (
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{approved ? ui.approved : ui.approve}</span>
            </button>
            {approved && (
              <button
                type="button"
                data-testid="hero-demo-reset"
                onClick={() => flip(`a:${s.id}`)}
                className="k-btn-secondary k-btn-compact px-2.5 py-1 text-[11px]"
              >
                {ui.reset}
              </button>
            )}
          </div>
        </MessageCard>
      </div>

      <div className="k-showcase-foot">
        <span>{pick(s.footL)}</span>
        <span>{pick(s.footR)}</span>
      </div>
    </div>
  );
}
