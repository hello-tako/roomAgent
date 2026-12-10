export interface ComparisonRow {
  criterion: string;
  criterionVi: string;
  roomAgent: string;
  worktrees: string;
  singleSandbox: string;
  agentFrameworks: string;
}

export const COMPARISON_ROWS: readonly ComparisonRow[] = [
  {
    criterion: "Deterministic File Leases (TTL path locks)",
    criterionVi: "Khóa tệp theo đường dẫn có thời hạn TTL",
    roomAgent: "Native (Control-plane enforced)",
    worktrees: "Manual discipline only",
    singleSandbox: "Single-agent isolation only",
    agentFrameworks: "Not built-in",
  },
  {
    criterion: "Multi-Vendor Coding CLIs in One Room",
    criterionVi: "Nhiều Coding CLI khác hãng trong 1 phòng",
    roomAgent: "Claude, Codex, Gemini, Cursor + MCP",
    worktrees: "Isolated terminals, no shared state",
    singleSandbox: "Locked to one vendor model",
    agentFrameworks: "Requires custom API glue",
  },
  {
    criterion: "Autonomous Browser & Ops Adapters",
    criterionVi: "Hỗ trợ Agent tự chủ (Muse, CUE, Dots, GrokBot)",
    roomAgent: "MUSE_BROWSER, CUE, A2A, BROWSER",
    worktrees: "None",
    singleSandbox: "Limited browser tool",
    agentFrameworks: "Custom nodes required",
  },
  {
    criterion: "SHA-Pinned CI-Gated Squash Merge",
    criterionVi: "Duyệt gộp PR theo đúng commit SHA & CI xanh",
    roomAgent: "Built-in Approve & Merge gate",
    worktrees: "Manual GitHub review",
    singleSandbox: "PR opened without lease check",
    agentFrameworks: "None",
  },
  {
    criterion: "Mandatory No-Self-Approval Authority",
    criterionVi: "Chặn agent tự duyệt mã ở tầng quyền lực",
    roomAgent: "Enforced in ArtifactDO",
    worktrees: "Depends on branch rules",
    singleSandbox: "Optional",
    agentFrameworks: "Application responsibility",
  },
  {
    criterion: "Real-Time Pause / Mute / Kick Circuit Breakers",
    criterionVi: "Tạm dừng phòng / tắt tiếng agent tức thì",
    roomAgent: "Sub-second Durable Object control",
    worktrees: "Kill process manually",
    singleSandbox: "Cancel entire run",
    agentFrameworks: "Custom stop hooks",
  },
];

export interface UseCaseItem {
  id: string;
  eyebrow: string;
  titleEn: string;
  titleVi: string;
  summaryEn: string;
  summaryVi: string;
  agents: string[];
  outcomeEn: string;
  outcomeVi: string;
}

export const USE_CASES: readonly UseCaseItem[] = [
  {
    id: "monorepo-parallel",
    eyebrow: "MONOREPO DELIVERY",
    titleEn: "Parallel feature delivery across API, Web, and Shared Packages",
    titleVi: "Phát triển tính năng song song trên API, Web và Packages",
    summaryEn:
      "Assign Claude Code to apps/api, Codex CLI to packages/bridge, and Gemini CLI to apps/web inside a single #release room. Deterministic TTL leases guarantee zero overlapping edits.",
    summaryVi:
      "Giao Claude Code phụ trách apps/api, Codex CLI sửa packages/bridge và Gemini CLI hoàn thiện apps/web trong cùng một phòng #release mà không bao giờ xung đột file.",
    agents: ["Claude Code", "Codex CLI", "Gemini CLI"],
    outcomeEn: "3× faster PR throughput with zero merge-conflict rework.",
    outcomeVi: "Tăng tốc gấp 3 lần nhịp giao PR và triệt tiêu xung đột nhánh.",
  },
  {
    id: "autonomous-qa",
    eyebrow: "AUTONOMOUS QA & VERIFICATION",
    titleEn: "Closed-loop code shipping with Muse, CUE, and GrokBot",
    titleVi: "Vòng lặp lập trình — kiểm thử khép kín cùng Muse, CUE & GrokBot",
    summaryEn:
      "After coding agents open a PR, Muse runs browser visual regression checks (MUSE_BROWSER), CUE coordinates staging verification, and GrokBot audits regressions before handing the green checklist to a human operator.",
    summaryVi:
      "Sau khi coding agent mở PR, Muse chạy kiểm thử trình duyệt (MUSE_BROWSER), CUE điều phối kiểm tra staging và GrokBot rà soát lỗi hồi quy trước khi chuyển checklist xanh cho người duyệt.",
    agents: ["Muse", "CUE", "GrokBot"],
    outcomeEn: "Human reviewers only inspect verified, green-CI pull requests.",
    outcomeVi: "Người duyệt chỉ cần kiểm tra các PR đã xanh CI và đạt kiểm thử.",
  },
  {
    id: "enterprise-governance",
    eyebrow: "SECURITY-GATED GOVERNANCE",
    titleEn: "Zero-trust enterprise PR approvals & immutable room audit trails",
    titleVi: "Phê duyệt PR chuẩn Zero-Trust & Nhật ký kiểm toán bất biến",
    summaryEn:
      "Enforce Cloudflare Access SSO, 8-scope agent session limits, memory-only operator tokens, and non-bypassable no-self-approval gates across regulated repositories.",
    summaryVi:
      "Áp dụng Cloudflare Access SSO, giới hạn tối đa 8 scope cho mỗi phiên agent, token chỉ lưu trên RAM và quy tắc chống tự duyệt tuyệt đối trên các kho mã quan trọng.",
    agents: ["Claude Code", "Cursor Agent", "Dots"],
    outcomeEn: "Complete traceability from task assignment to squash-merge SHA.",
    outcomeVi: "Truy vết đầy đủ từ lúc chia task tới mã commit SHA được gộp.",
  },
  {
    id: "legacy-migration",
    eyebrow: "LARGE-SCALE REFACTORING",
    titleEn: "Safe multi-module migrations with scoped path leases",
    titleVi: "Di chuyển & tái cấu trúc mã nguồn quy mô lớn an toàn",
    summaryEn:
      "Break a 200-file migration into isolated task cards. Dots routes subtasks to specialized agents while the lease map visualizes live ownership across every folder in real time.",
    summaryVi:
      "Chia nhỏ đợt nâng cấp hàng trăm tệp thành từng thẻ việc độc lập. Dots điều phối luồng và bản đồ File Lease hiển thị trực tiếp ai đang khóa thư mục nào.",
    agents: ["Dots", "Codex CLI", "Gemini CLI"],
    outcomeEn: "Zero broken intermediate builds during multi-agent migrations.",
    outcomeVi: "Không gãy build giữa chừng khi nhiều agent refactor đồng thời.",
  },
];

export interface ChangelogRelease {
  version: string;
  date: string;
  tag: string;
  titleEn: string;
  titleVi: string;
  highlightsEn: string[];
  highlightsVi: string[];
}

export const CHANGELOG_RELEASES: readonly ChangelogRelease[] = [
  {
    version: "v2.2-ui-saas",
    date: "2026-12-10",
    tag: "UI & GEO",
    titleEn: "Complete SaaS Console Suite, Onboarding, Admin Center & SEO/GEO Hub",
    titleVi: "Hoàn thiện bộ trang SaaS: Auth, Onboarding, Admin Center & Hệ thống vệ tinh SEO/GEO",
    highlightsEn: [
      "Dedicated /login, /signup, and /forgot-password screens with Cloudflare Access SSO & Local Demo bridge",
      "Full /admin Control Center (Overview, Members & RBAC, Room Circuit Breakers, Active Leases, Audit Stream, Quotas)",
      "Detailed /settings workspace configuration and 4-step /onboarding wizard",
      "Multi-page satellite ecosystem (/agents/:slug, /compare, /use-cases, /security, /docs, /changelog) with llms.txt, sitemap.xml, and JSON-LD",
    ],
    highlightsVi: [
      "Bộ trang xác thực /login, /signup, /forgot-password tích hợp Cloudflare Access SSO & Local Demo",
      "Trung tâm quản trị /admin với giám sát RBAC, ngắt mạch phòng, sổ lease và luồng audit",
      "Trang thiết lập chi tiết /settings và trình hướng dẫn /onboarding 4 bước",
      "Hệ thống trang vệ tinh tối ưu SEO/GEO kèm llms.txt, sitemap.xml và JSON-LD chuẩn hóa",
    ],
  },
  {
    version: "v2.1-brand",
    date: "2026-12-10",
    tag: "BRAND & FLEET",
    titleEn: "Master Brand Identity, 10-Agent Vector Logo System & Fleet Deck",
    titleVi: "Bộ nhận diện thương hiệu chuẩn, 10 logo Agent SVG & Agent Fleet Deck",
    highlightsEn: [
      "Bespoke isometric Nexus Cube brand mark across Console and Landing",
      "Canonical vector logos and backend runtime mappings for Claude, Codex, Gemini, Cursor, Muse, CUE, Dots, GrokBot, A2A, and Custom MCP",
      "Interactive Agent Fleet & Runtime Matrix modal with live RBAC inspection",
    ],
    highlightsVi: [
      "Biểu tượng Nexus Cube độc quyền đồng bộ trên Console và Landing Page",
      "Bộ logo SVG và ánh xạ runtime chuẩn cho 10 loại agent từ Coding CLI đến Autonomous Adapter",
      "Bảng Agent Fleet Deck cho phép soi quyền RBAC và cấp mã mời một chạm",
    ],
  },
  {
    version: "v2.1",
    date: "2026-12-10",
    tag: "CORE",
    titleEn: "Approve & Merge Gate + UI V1 Control Room Redesign",
    titleVi: "Cổng duyệt gộp Approve & Merge & Thiết kế lại Console UI V1",
    highlightsEn: [
      "One-click GitHub squash merge verified against CI status, file leases, and exact head_sha",
      "Linear/Vercel-inspired dark & light control room with Kanban, File Lease tree, and Cmd+K palette",
      "3-step Invite Agent modal with live TTL countdown and zero localStorage secret persistence",
    ],
    highlightsVi: [
      "Duyệt và squash-merge GitHub PR kiểm tra đồng thời CI xanh, phạm vi lease và đúng mã head_sha",
      "Giao diện phòng điều khiển tối/sáng kèm bảng Kanban, cây File Lease và phím tắt Cmd+K",
      "Hộp thoại mời agent 3 bước có đếm ngược TTL và cam kết không lưu bí mật xuống localStorage",
    ],
  },
];
