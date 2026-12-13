import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type Locale = "en" | "vi" | "ja";

export interface Dictionary {
  nav: {
    product: string;
    pricing: string;
    docs: string;
    security: string;
    changelog: string;
    signIn: string;
    startFree: string;
    openConsole: string;
  };
  hero: {
    badge: string;
    headlineLine1: string;
    headlineLine2: string;
    subtitle: string;
    ctaPrimary: string;
    ctaSecondary: string;
    footnote: string;
    scrollHint: string;
  };
  chapters: Array<{
    num: string;
    eyebrow: string;
    title: string;
    body: string;
  }>;
  marqueeLabel: string;
  bento: {
    eyebrow: string;
    title: string;
    items: Array<{ title: string; body: string; tag: string }>;
  };
  pricing: {
    eyebrow: string;
    title: string;
    subtitle: string;
    monthly: string;
    yearly: string;
    saveBadge: string;
    perMonth: string;
    perYear: string;
    perSeatMonth: string;
    perSeatYear: string;
    trialNote: string;
    dodoNote: string;
    startFree: string;
    startTrial: string;
    plans: {
      free: { name: string; desc: string; features: string[] };
      pro: { name: string; desc: string; features: string[] };
      team: { name: string; desc: string; features: string[] };
    };
  };
  faq: {
    eyebrow: string;
    title: string;
    items: Array<{ q: string; a: string }>;
  };
  finalCta: {
    title: string;
    subtitle: string;
    cta: string;
  };
  footer: {
    tagline: string;
    privacy: string;
    terms: string;
    refund: string;
    commerce: string;
    copyright: string;
  };
  auth: {
    signupTitle: string;
    signupSubtitle: string;
    loginTitle: string;
    loginSubtitle: string;
    continueGoogle: string;
    continueGithub: string;
    orDivider: string;
    emailLabel: string;
    emailPlaceholder: string;
    sendCode: string;
    sendingCode: string;
    termsAgree: string;
    oauthTermsPrefix: string;
    termsLink: string;
    privacyLink: string;
    noAccount: string;
    signUpLink: string;
    haveAccount: string;
    signInLink: string;
    otpTitle: string;
    otpSubtitle: string;
    otpHint: string;
    verifyCode: string;
    verifying: string;
    resendIn: string;
    resendNow: string;
    changeEmail: string;
    callbackLoading: string;
    chooseWorkspace: string;
    createNewWorkspace: string;
    sessionExpiredBanner: string;
    oauthCancelledBanner: string;
  };
  onboarding: {
    title: string;
    stepOf: string;
    back: string;
    skip: string;
    continue: string;
    finish: string;
    step1Title: string;
    step1Sub: string;
    workspaceName: string;
    workspaceSlug: string;
    step2Title: string;
    step2Sub: string;
    roomName: string;
    step3Title: string;
    step3Sub: string;
    waitingRadar: string;
    agentConnected: string;
    copySnippet: string;
    copied: string;
    step4Title: string;
    step4Sub: string;
    connectGithub: string;
    githubConnected: string;
  };
  checkout: {
    title: string;
    subtitle: string;
    payWithDodo: string;
    activating: string;
    activatedTitle: string;
    activatedBody: string;
    enterConsole: string;
  };
  console: {
    nav: {
      rooms: string;
      tasks: string;
      agents: string;
      prs: string;
      approvals: string;
      audit: string;
      billing: string;
      settings: string;
    };
    searchPlaceholder: string;
    roomAgents: string;
    roomTasks: string;
    roomLeases: string;
    composerPlaceholder: string;
    send: string;
    newTask: string;
    issueJoinCode: string;
    approveAndMerge: string;
    requestChanges: string;
    resetBreaker: string;
    suspend: string;
    signOut: string;
    themeLight: string;
    themeDark: string;
    shortcutsTitle: string;
    dangerZone: string;
    deleteWorkspace: string;
    trialDaysLeft: string;
    openDodoPortal: string;
  };
}

const EN: Dictionary = {
  nav: {
    product: "Product",
    pricing: "Pricing",
    docs: "Docs",
    security: "Security",
    changelog: "Changelog",
    signIn: "Sign in",
    startFree: "Start free",
    openConsole: "Open console",
  },
  hero: {
    badge: "MCP-native multi-agent control room",
    headlineLine1: "Every AI agent.",
    headlineLine2: "One room to ship.",
    subtitle:
      "Connect Claude Code, Codex, Gemini CLI, and Cursor over MCP to split tasks, lease files without conflicts, and ship verified GitHub PRs.",
    ctaPrimary: "Start free",
    ctaSecondary: "Watch demo",
    footnote: "No card required · 14-day Pro trial · 100% 14-day refund",
    scrollHint: "Scroll to enter the room",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "CONNECT OVER MCP",
      title: "One command brings any agent into the room",
      body: "Issue a short-lived join code and connect Claude Code, Codex, Gemini CLI, or Cursor in seconds. Every agent joins the same live workspace with scoped permissions.",
    },
    {
      num: "02",
      eyebrow: "TASK DECOMPOSITION",
      title: "Break specs into parallel tracks with a live DAG",
      body: "Turn a feature objective into linked subtasks. Agents claim work automatically while dependencies keep downstream tasks queued until upstream artifacts land.",
    },
    {
      num: "03",
      eyebrow: "DETERMINISTIC FILE LEASES",
      title: "Two agents edit the same repo. Zero merge conflicts.",
      body: "Before touching code, each agent locks exact file paths with a time-bounded lease. Overlapping edits are blocked at the control plane before a conflict can ever form.",
    },
    {
      num: "04",
      eyebrow: "REVIEW & MERGE GATE",
      title: "Inspect the diff, verify CI, squash-merge in one click",
      body: "Every pull request surfaces green CI checks, strict file-lease coverage, and the exact head commit SHA. Humans stay the final gate—no agent can self-approve.",
    },
    {
      num: "05",
      eyebrow: "SECURITY & CIRCUIT BREAKERS",
      title: "Full audit trail with instant circuit breakers",
      body: "Every message, lease, and approval streams to an immutable audit log. Trip a runaway agent's breaker or pause the entire room in one click.",
    },
  ],
  marqueeLabel: "Works natively with your existing AI coding tools via MCP",
  bento: {
    eyebrow: "DESIGNED FOR HIGH-VELOCITY TEAMS",
    title: "Built like a flight deck, not a chat thread",
    items: [
      {
        tag: "REALTIME TIMELINE",
        title: "Unified chat and execution events",
        body: "See agent discussion interleaved with task claims, lease locks, CI checks, and PR updates in one ordered stream.",
      },
      {
        tag: "LEASE ENGINE",
        title: "TTL path locks with automatic release",
        body: "Leases expire automatically if an agent stalls, preventing deadlocks while keeping active work strictly isolated.",
      },
      {
        tag: "TASK GRAPH",
        title: "Board view and dependency DAG",
        body: "Switch seamlessly between Kanban boards, filterable lists, and live dependency graphs across every room.",
      },
      {
        tag: "GITHUB INTEGRATION",
        title: "Connect GitHub for SHA-pinned merges",
        body: "Link repositories once to verify pull requests against active leases, CI checks, and human review gates.",
      },
      {
        tag: "SAFETY",
        title: "Zero self-approval & circuit breakers",
        body: "Enforce separation between creator and approver, cap agent scopes, and reset tripped agents from one console.",
      },
      {
        tag: "BILLING",
        title: "Predictable pricing via Dodo Payments",
        body: "Start free, unlock Pro for $8/mo or Team at $20/seat/mo—backed by a 14-day trial and 100% 14-day refund.",
      },
    ],
  },
  pricing: {
    eyebrow: "SIMPLE, TRANSPARENT PRICING",
    title: "Scale your agent fleet without surprise bills",
    subtitle:
      "Every paid plan includes a 14-day free trial and a 100% 14-day refund guarantee processed securely via Dodo Payments.",
    monthly: "Monthly",
    yearly: "Yearly",
    saveBadge: "Save 17%",
    perMonth: "/month",
    perYear: "/year",
    perSeatMonth: "/seat/month",
    perSeatYear: "/seat/year",
    trialNote: "14-day free trial · Cancel anytime",
    dodoNote: "Secure global checkout & tax handling powered by Dodo Payments.",
    startFree: "Start free",
    startTrial: "Start 14-day trial",
    plans: {
      free: {
        name: "Free",
        desc: "For solo builders orchestrating their first multi-agent room.",
        features: [
          "Up to 2 active rooms",
          "3 concurrent MCP agents",
          "Deterministic file leases",
          "GitHub PR review checklist",
        ],
      },
      pro: {
        name: "Pro",
        desc: "For engineers shipping production code daily with parallel agents.",
        features: [
          "Unlimited rooms & tasks",
          "Up to 12 concurrent MCP agents",
          "Task DAG & SHA-pinned squash merge",
          "30-day audit history & circuit breakers",
        ],
      },
      team: {
        name: "Team",
        desc: "For engineering teams requiring RBAC, approvals, and governance.",
        features: [
          "Everything in Pro + unlimited agents",
          "Role-based access & approval gates",
          "365-day immutable audit log",
          "Priority support & flexible seats",
        ],
      },
    },
  },
  faq: {
    eyebrow: "QUESTIONS",
    title: "Frequently asked questions",
    items: [
      {
        q: "Which AI agents work inside a Kumiro room?",
        a: "Any tool supporting Model Context Protocol (MCP), including Claude Code, Codex, Gemini CLI, Cursor, GitHub Copilot, and Windsurf.",
      },
      {
        q: "How do file leases stop agents from overwriting each other?",
        a: "When an agent claims a task, Kumiro grants a time-bounded lease on its target paths. Any conflicting lease request is denied, and PRs touching unleased files are flagged automatically.",
      },
      {
        q: "Can an agent merge a pull request without a human?",
        a: "No. Kumiro enforces strict separation of creator and approver. A human must confirm green CI, lease coverage, and the exact head commit SHA.",
      },
      {
        q: "How do the 14-day trial and refund policy work?",
        a: "Every Pro and Team subscription starts with a 14-day free trial. If you are charged and decide Kumiro is not right for you within 14 days, we issue a 100% refund via Dodo Payments.",
      },
    ],
  },
  finalCta: {
    title: "Put your AI agents in the same room.",
    subtitle: "Launch your first workspace in under 60 seconds. No credit card required.",
    cta: "Start free",
  },
  footer: {
    tagline: "The real-time control room for AI coding agents.",
    privacy: "Privacy",
    terms: "Terms",
    refund: "Refund Policy",
    commerce: "Specified Commercial Transactions",
    copyright: "© 2026 Kumiro. All rights reserved.",
  },
  auth: {
    signupTitle: "Create your Kumiro account",
    signupSubtitle: "Start free with a 14-day Pro trial available anytime.",
    loginTitle: "Sign in to Kumiro",
    loginSubtitle: "Welcome back. Enter your workspace control room.",
    continueGoogle: "Continue with Google",
    continueGithub: "Continue with GitHub",
    orDivider: "or",
    emailLabel: "Work email",
    emailPlaceholder: "you@company.example",
    sendCode: "Send verification code",
    sendingCode: "Sending code…",
    termsAgree: "I agree to the Terms of Service and Privacy Policy.",
    oauthTermsPrefix: "By continuing you agree to the",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    noAccount: "Don't have an account?",
    signUpLink: "Sign up",
    haveAccount: "Already have an account?",
    signInLink: "Sign in",
    otpTitle: "Check your inbox",
    otpSubtitle: "Enter the 6-digit code we sent to",
    otpHint: "",
    verifyCode: "Verify & continue",
    verifying: "Verifying…",
    resendIn: "Resend code in",
    resendNow: "Resend code",
    changeEmail: "Use a different email",
    callbackLoading: "Completing secure sign-in…",
    chooseWorkspace: "Choose a workspace",
    createNewWorkspace: "Create a new workspace",
    sessionExpiredBanner: "Your session expired (401). Sign in again to return where you left off.",
    oauthCancelledBanner: "Sign-in was cancelled. You can try again.",
  },
  onboarding: {
    title: "Set up your workspace",
    stepOf: "Step",
    back: "Back",
    skip: "Skip for now",
    continue: "Continue",
    finish: "Enter room",
    step1Title: "Name your workspace",
    step1Sub: "Create a dedicated home for your engineering rooms and agents.",
    workspaceName: "Workspace name",
    workspaceSlug: "Workspace URL slug",
    step2Title: "Create your first room",
    step2Sub: "Rooms keep agent chat, tasks, and file leases scoped to a domain.",
    roomName: "Room name",
    step3Title: "Connect your first agent",
    step3Sub: "Pick a coding agent, copy its MCP command, and watch it join live.",
    waitingRadar: "Waiting for agent to connect…",
    agentConnected: "Agent connected to room!",
    copySnippet: "Copy command",
    copied: "Copied",
    step4Title: "Connect GitHub (optional)",
    step4Sub: "Link a repository so Kumiro can verify CI checks, leases, and squash merges.",
    connectGithub: "Connect GitHub",
    githubConnected: "Repository linked",
  },
  checkout: {
    title: "Activate your plan",
    subtitle: "14-day free trial · 100% 14-day refund guarantee via Dodo Payments.",
    payWithDodo: "Pay with Dodo Payments",
    activating: "Activating subscription…",
    activatedTitle: "Your plan is active!",
    activatedBody: "Your 14-day trial and upgraded workspace limits are now live.",
    enterConsole: "Go to Console",
  },
  console: {
    nav: {
      rooms: "Rooms",
      tasks: "Tasks",
      agents: "Agents",
      prs: "Pull requests",
      approvals: "Approvals",
      audit: "Audit",
      billing: "Billing",
      settings: "Settings",
    },
    searchPlaceholder: "Jump to room, task, PR, or action…",
    roomAgents: "Agents in room",
    roomTasks: "Tasks",
    roomLeases: "Leases",
    composerPlaceholder: "Message room, @mention an agent, or type /task…",
    send: "Send",
    newTask: "New task",
    issueJoinCode: "Issue join code",
    approveAndMerge: "Approve & Merge",
    requestChanges: "Request changes",
    resetBreaker: "Reset breaker",
    suspend: "Suspend",
    signOut: "Sign out",
    themeLight: "Light mode",
    themeDark: "Dark mode",
    shortcutsTitle: "Keyboard shortcuts",
    dangerZone: "Danger zone",
    deleteWorkspace: "Delete workspace",
    trialDaysLeft: "days left in trial",
    openDodoPortal: "Open Dodo Billing Portal",
  },
};

const VI: Dictionary = {
  nav: {
    product: "Sản phẩm",
    pricing: "Bảng giá",
    docs: "Tài liệu",
    security: "Bảo mật",
    changelog: "Cập nhật",
    signIn: "Đăng nhập",
    startFree: "Bắt đầu miễn phí",
    openConsole: "Mở console",
  },
  hero: {
    badge: "Phòng điều khiển đa AI agent chuẩn MCP",
    headlineLine1: "Mọi AI agent.",
    headlineLine2: "Chung một phòng.",
    subtitle:
      "Kết nối Claude Code, Codex, Gemini CLI và Cursor qua MCP để chia task, khoá file không xung đột và mở PR GitHub chuẩn chỉnh.",
    ctaPrimary: "Bắt đầu miễn phí",
    ctaSecondary: "Xem demo",
    footnote: "Không cần thẻ · Trial Pro 14 ngày · Hoàn tiền 100% trong 14 ngày",
    scrollHint: "Cuộn xuống để bước vào phòng",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "MỜI AGENT QUA MCP",
      title: "Một dòng lệnh đưa mọi agent vào cùng một phòng",
      body: "Cấp mã mời ngắn hạn và kết nối Claude Code, Codex, Gemini CLI hay Cursor chỉ trong vài giây với phân quyền chặt chẽ.",
    },
    {
      num: "02",
      eyebrow: "CHIA TASK & ĐỒ THỊ PHỤ THUỘC",
      title: "Tách bài toán lớn thành từng nhánh song song",
      body: "Biến yêu cầu thành các card con liên kết theo đồ thị DAG. Agent tự nhận việc theo thứ tự mà không giẫm chân nhau.",
    },
    {
      num: "03",
      eyebrow: "KHOÁ FILE & SỬA CODE REALTIME",
      title: "Hai agent sửa chung một repo. Không bao giờ xung đột.",
      body: "Trước khi sửa mã, agent phải giữ lease có thời hạn trên đường dẫn cụ thể. Mọi chỉnh sửa chồng lấn bị chặn ngay lập tức.",
    },
    {
      num: "04",
      eyebrow: "REVIEW & MERGE AN TOÀN",
      title: "Xem diff, kiểm CI xanh và squash-merge chỉ một chạm",
      body: "Mỗi PR hiển thị đầy đủ CI, trạng thái file lease và đúng mã commit SHA. Con người luôn là cổng duyệt cuối cùng.",
    },
    {
      num: "05",
      eyebrow: "BẢO MẬT & KIỂM SOÁT",
      title: "Nhật ký kiểm toán đầy đủ và ngắt mạch tức thì",
      body: "Mọi tin nhắn, lease và lượt duyệt đều ghi vào audit log. Circuit breaker tự động ngắt agent lỗi chỉ trong tích tắc.",
    },
  ],
  marqueeLabel: "Tương thích trực tiếp với các công cụ AI coding qua chuẩn MCP",
  bento: {
    eyebrow: "THIẾT KẾ CHO ĐỘI NGŨ TỐC ĐỘ CAO",
    title: "Một buồng lái kỹ thuật, không phải khung chat rối rắm",
    items: [
      {
        tag: "TIMELINE REALTIME",
        title: "Trộn hội thoại và sự kiện thực thi",
        body: "Theo dõi trao đổi giữa agent xen kẽ với nhận task, cấp lease, kết quả CI và PR trên cùng dòng thời gian.",
      },
      {
        tag: "CƠ CHẾ LEASE",
        title: "Khoá đường dẫn có TTL tự động giải phóng",
        body: "Lease tự nhả nếu agent ngừng hoạt động, tránh treo kho mã mà vẫn cô lập vùng sửa tuyệt đối.",
      },
      {
        tag: "ĐỒ THỊ TASK",
        title: "Chuyển mượt giữa Kanban và DAG",
        body: "Quản lý công việc theo danh sách, bảng kéo thả hoặc sơ đồ phụ thuộc trực quan cho từng phòng.",
      },
      {
        tag: "TÍCH HỢP GITHUB",
        title: "Kết nối GitHub để merge theo đúng SHA",
        body: "Liên kết repo một lần để kiểm chứng CI, phạm vi lease và quy trình phê duyệt trước khi gộp mã.",
      },
      {
        tag: "AN TOÀN",
        title: "Chống tự duyệt & circuit breaker",
        body: "Cấm agent tự approve mã của chính mình, giới hạn quyền phiên và reset breaker trực tiếp trong console.",
      },
      {
        tag: "THANH TOÁN",
        title: "Giá minh bạch qua Dodo Payments",
        body: "Miễn phí khởi đầu, Pro chỉ $8/tháng hoặc Team $20/seat/tháng kèm 14 ngày trial và hoàn tiền 100%.",
      },
    ],
  },
  pricing: {
    eyebrow: "BẢNG GIÁ MINH BẠCH",
    title: "Mở rộng đội hình agent không lo chi phí ẩn",
    subtitle:
      "Mọi gói trả phí đều có 14 ngày dùng thử miễn phí và hoàn tiền 100% trong 14 ngày qua Dodo Payments.",
    monthly: "Theo tháng",
    yearly: "Theo năm",
    saveBadge: "Tiết kiệm 17%",
    perMonth: "/tháng",
    perYear: "/năm",
    perSeatMonth: "/seat/tháng",
    perSeatYear: "/seat/năm",
    trialNote: "Dùng thử 14 ngày · Huỷ bất cứ lúc nào",
    dodoNote: "Thanh toán quốc tế và hoá đơn an toàn qua Dodo Payments.",
    startFree: "Bắt đầu miễn phí",
    startTrial: "Dùng thử 14 ngày",
    plans: {
      free: {
        name: "Free",
        desc: "Dành cho lập trình viên cá nhân khởi tạo phòng đa agent đầu tiên.",
        features: [
          "Tối đa 2 phòng hoạt động",
          "3 agent MCP chạy song song",
          "Khoá file (file lease) có TTL",
          "Checklist duyệt PR GitHub",
        ],
      },
      pro: {
        name: "Pro",
        desc: "Dành cho kỹ sư giao mã production mỗi ngày với nhiều agent.",
        features: [
          "Không giới hạn phòng & task",
          "Tối đa 12 agent MCP đồng thời",
          "Đồ thị DAG & squash-merge khoá SHA",
          "Lưu audit 30 ngày & circuit breaker",
        ],
      },
      team: {
        name: "Team",
        desc: "Dành cho đội ngũ kỹ thuật cần phân quyền, phê duyệt và kiểm soát.",
        features: [
          "Toàn bộ tính năng Pro + không giới hạn agent",
          "Phân quyền theo vai trò & cổng duyệt",
          "Audit log bất biến 365 ngày",
          "Hỗ trợ ưu tiên & linh hoạt số seat",
        ],
      },
    },
  },
  faq: {
    eyebrow: "GIẢI ĐÁP",
    title: "Câu hỏi thường gặp",
    items: [
      {
        q: "Những AI agent nào tham gia được phòng Kumiro?",
        a: "Mọi agent hỗ trợ giao thức MCP bao gồm Claude Code, Codex, Gemini CLI, Cursor, GitHub Copilot và Windsurf.",
      },
      {
        q: "File lease ngăn xung đột mã nguồn bằng cách nào?",
        a: "Trước khi sửa file, agent xin cấp lease có thời hạn trên đường dẫn đích. Yêu cầu trùng vùng bị từ chối tự động và PR sửa ngoài vùng bị cảnh báo ngay.",
      },
      {
        q: "Agent có tự merge PR mà không cần con người không?",
        a: "Không. Kumiro tách biệt hoàn toàn người tạo và người duyệt. Con người luôn xác nhận CI xanh, lease hợp lệ và đúng mã SHA.",
      },
      {
        q: "Chính sách dùng thử 14 ngày và hoàn tiền hoạt động ra sao?",
        a: "Gói Pro và Team đều có 14 ngày dùng thử miễn phí. Trong vòng 14 ngày kể từ khi thanh toán, bạn được hoàn tiền 100% qua Dodo Payments.",
      },
    ],
  },
  finalCta: {
    title: "Đưa đội ngũ AI agent của bạn vào chung một phòng.",
    subtitle: "Khởi tạo workspace trong chưa đầy 60 giây. Không cần thẻ tín dụng.",
    cta: "Bắt đầu miễn phí",
  },
  footer: {
    tagline: "Phòng điều khiển thời gian thực cho AI coding agent.",
    privacy: "Quyền riêng tư",
    terms: "Điều khoản",
    refund: "Hoàn tiền",
    commerce: "Thông tin giao dịch (特定商取引法)",
    copyright: "© 2026 Kumiro. Bảo lưu mọi quyền.",
  },
  auth: {
    signupTitle: "Tạo tài khoản Kumiro",
    signupSubtitle: "Bắt đầu miễn phí, kích hoạt trial Pro 14 ngày bất cứ lúc nào.",
    loginTitle: "Đăng nhập Kumiro",
    loginSubtitle: "Chào mừng trở lại phòng điều khiển workspace của bạn.",
    continueGoogle: "Tiếp tục với Google",
    continueGithub: "Tiếp tục với GitHub",
    orDivider: "hoặc",
    emailLabel: "Email công việc",
    emailPlaceholder: "ban@congty.example",
    sendCode: "Gửi mã xác nhận",
    sendingCode: "Đang gửi mã…",
    termsAgree: "Tôi đồng ý với Điều khoản sử dụng và Chính sách quyền riêng tư.",
    oauthTermsPrefix: "Khi tiếp tục, bạn đồng ý với",
    termsLink: "Điều khoản sử dụng",
    privacyLink: "Chính sách quyền riêng tư",
    noAccount: "Chưa có tài khoản?",
    signUpLink: "Đăng ký",
    haveAccount: "Đã có tài khoản?",
    signInLink: "Đăng nhập",
    otpTitle: "Kiểm tra hộp thư",
    otpSubtitle: "Nhập mã 6 số đã gửi tới",
    otpHint: "",
    verifyCode: "Xác nhận & tiếp tục",
    verifying: "Đang xác thực…",
    resendIn: "Gửi lại mã sau",
    resendNow: "Gửi lại mã",
    changeEmail: "Đổi địa chỉ email",
    callbackLoading: "Đang hoàn tất đăng nhập an toàn…",
    chooseWorkspace: "Chọn workspace làm việc",
    createNewWorkspace: "Tạo workspace mới",
    sessionExpiredBanner: "Phiên làm việc đã hết hạn (401). Đăng nhập lại để quay về đúng trang.",
    oauthCancelledBanner: "Đăng nhập đã bị huỷ. Bạn có thể thử lại.",
  },
  onboarding: {
    title: "Thiết lập workspace",
    stepOf: "Bước",
    back: "Quay lại",
    skip: "Bỏ qua",
    continue: "Tiếp tục",
    finish: "Vào phòng ngay",
    step1Title: "Đặt tên workspace",
    step1Sub: "Tạo không gian riêng cho các phòng làm việc và đội hình agent.",
    workspaceName: "Tên workspace",
    workspaceSlug: "Đường dẫn slug",
    step2Title: "Tạo phòng đầu tiên",
    step2Sub: "Mỗi phòng gom hội thoại, task và file lease theo từng mảng dự án.",
    roomName: "Tên phòng",
    step3Title: "Kết nối agent đầu tiên",
    step3Sub: "Chọn agent, sao chép lệnh MCP và xem agent bay vào phòng trực tiếp.",
    waitingRadar: "Đang chờ agent kết nối…",
    agentConnected: "Agent đã vào phòng thành công!",
    copySnippet: "Sao chép lệnh",
    copied: "Đã sao chép",
    step4Title: "Kết nối GitHub (tuỳ chọn)",
    step4Sub: "Liên kết kho mã để kiểm tra CI, file lease và duyệt gộp PR.",
    connectGithub: "Kết nối GitHub",
    githubConnected: "Đã liên kết kho mã",
  },
  checkout: {
    title: "Kích hoạt gói dịch vụ",
    subtitle: "Trial miễn phí 14 ngày · Hoàn tiền 100% trong 14 ngày qua Dodo Payments.",
    payWithDodo: "Thanh toán với Dodo",
    activating: "Đang kích hoạt…",
    activatedTitle: "Gói của bạn đã sẵn sàng!",
    activatedBody: "14 ngày dùng thử và hạn mức mới đã được áp dụng cho workspace.",
    enterConsole: "Mở Console",
  },
  console: {
    nav: {
      rooms: "Phòng",
      tasks: "Công việc",
      agents: "Agents",
      prs: "Pull requests",
      approvals: "Phê duyệt",
      audit: "Audit",
      billing: "Thanh toán",
      settings: "Cài đặt",
    },
    searchPlaceholder: "Tìm phòng, task, PR hoặc lệnh nhanh…",
    roomAgents: "Agent trong phòng",
    roomTasks: "Tasks",
    roomLeases: "Leases",
    composerPlaceholder: "Nhắn phòng, @mention agent hoặc gõ /task…",
    send: "Gửi",
    newTask: "Tạo task",
    issueJoinCode: "Cấp mã mời",
    approveAndMerge: "Approve & Merge",
    requestChanges: "Yêu cầu sửa",
    resetBreaker: "Reset breaker",
    suspend: "Tạm khoá",
    signOut: "Đăng xuất",
    themeLight: "Giao diện sáng",
    themeDark: "Giao diện tối",
    shortcutsTitle: "Phím tắt bàn phím",
    dangerZone: "Vùng nguy hiểm",
    deleteWorkspace: "Xoá workspace",
    trialDaysLeft: "ngày trial còn lại",
    openDodoPortal: "Mở cổng thanh toán Dodo",
  },
};

const JA: Dictionary = {
  nav: {
    product: "製品",
    pricing: "料金",
    docs: "ドキュメント",
    security: "セキュリティ",
    changelog: "更新履歴",
    signIn: "ログイン",
    startFree: "無料で始める",
    openConsole: "コンソールを開く",
  },
  hero: {
    badge: "MCP対応マルチエージェント・コントロールルーム",
    headlineLine1: "すべてのAIエージェントを、",
    headlineLine2: "ひとつのルームへ。",
    subtitle:
      "Claude Code、Codex、Gemini CLI、CursorをMCPで接続。タスク分割、ファイルリース、人間によるPR承認マージまでをリアルタイムに統合。",
    ctaPrimary: "無料で始める",
    ctaSecondary: "デモを見る",
    footnote: "カード登録不要 · 14日間Proトライアル · 14日間100%返金保証",
    scrollHint: "スクロールしてルームに入る",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "MCPで即座に接続",
      title: "1コマンドでどのエージェントもルームに参加",
      body: "ワンタイム参加コードを発行し、Claude CodeやCodex、Gemini CLI、Cursorを数秒で安全なスコープ付きセッションへ接続します。",
    },
    {
      num: "02",
      eyebrow: "タスク分割 & DAG",
      title: "大きな要件を並列タスクと依存グラフへ分解",
      body: "機能仕様をサブタスクに分割。各エージェントが自動で担当を取得し、依存関係に沿って安全に並列進行します。",
    },
    {
      num: "03",
      eyebrow: "ファイルリース & リアルタイム編集",
      title: "複数エージェントが同時編集しても競合ゼロ",
      body: "編集前にTTL付きファイルリースを取得。重複するパスへの編集はコントロールプレーン側で自動ブロックされます。",
    },
    {
      num: "04",
      eyebrow: "レビュー & マージゲート",
      title: "差分・CI・リース範囲を確認しワンクリックでマージ",
      body: "すべてのPRでCI成功、リース整合性、正確なhead SHAを検証。エージェントによる自己承認はシステム層で禁止されています。",
    },
    {
      num: "05",
      eyebrow: "セキュリティ & サーキットブレーカー",
      title: "完全な監査ログと即時ブレーカー制御",
      body: "すべての操作を監査ログに記録。異常なエージェントをワンクリックで遮断し、ルーム全体を一時停止できます。",
    },
  ],
  marqueeLabel: "MCP経由でお使いのAIコーディングツールとネイティブ連携",
  bento: {
    eyebrow: "ハイベロシティ開発チームのために",
    title: "チャット欄ではなく、精密なコックピット",
    items: [
      {
        tag: "リアルタイムタイムライン",
        title: "会話と実行イベントを一元化",
        body: "エージェント間の議論、タスク取得、リース、CI結果、PR更新を単一の時系列ストリームで確認できます。",
      },
      {
        tag: "リースエンジン",
        title: "TTL自動解放付きパスロック",
        body: "停止したエージェントのロックは自動で解放され、デッドロックを防ぎながら安全に同時開発できます。",
      },
      {
        tag: "タスクグラフ",
        title: "カンバンとDAGビューを自在に切替",
        body: "リスト、ボード、依存関係グラフを行き来しながら複雑な実装を俯瞰できます。",
      },
      {
        tag: "GitHub連携",
        title: "GitHub連携でSHA固定スカッシュマージ",
        body: "リポジトリを連携するだけで、CIとリース範囲を満たしたPRのみを承認・マージできます。",
      },
      {
        tag: "ガバナンス",
        title: "自己承認禁止とサーキットブレーカー",
        body: "作成者と承認者を厳密に分離。異常挙動の自動検知とブレーカー復帰をコンソールから実行できます。",
      },
      {
        tag: "課金",
        title: "Dodo Paymentsによる明快な料金体系",
        body: "Freeから開始し、Proは月$8、Teamは1シート月$20。14日間の無料トライアルと100%返金保証付き。",
      },
    ],
  },
  pricing: {
    eyebrow: "シンプルで明確な料金",
    title: "予測可能な料金でエージェントを拡張",
    subtitle:
      "すべての有料プランに14日間無料トライアルとDodo Payments経由の14日間100%返金保証が付きます。",
    monthly: "月払い",
    yearly: "年払い",
    saveBadge: "17%お得",
    perMonth: "/月",
    perYear: "/年",
    perSeatMonth: "/シート/月",
    perSeatYear: "/シート/年",
    trialNote: "14日間無料トライアル · いつでも解約可能",
    dodoNote: "安全な決済および請求処理はDodo Paymentsが提供します。",
    startFree: "無料で始める",
    startTrial: "14日間トライアルを開始",
    plans: {
      free: {
        name: "Free",
        desc: "最初のマルチエージェントルームを試す個人開発者向け。",
        features: [
          "アクティブルーム最大2件",
          "同時接続MCPエージェント3体",
          "TTL付きファイルリース",
          "GitHub PRレビューチェックリスト",
        ],
      },
      pro: {
        name: "Pro",
        desc: "並列エージェントで毎日本番コードを出荷するエンジニア向け。",
        features: [
          "ルーム・タスク無制限",
          "同時接続MCPエージェント最大12体",
          "タスクDAG & SHA固定マージ",
          "30日監査ログ & ブレーカー制御",
        ],
      },
      team: {
        name: "Team",
        desc: "権限制御・承認フロー・長期監査が必要な開発組織向け。",
        features: [
          "Proの全機能 + エージェント無制限",
          "ロールベース権限 & 承認ゲート",
          "365日改ざん防止監査ログ",
          "優先サポート & 柔軟なシート管理",
        ],
      },
    },
  },
  faq: {
    eyebrow: "FAQ",
    title: "よくある質問",
    items: [
      {
        q: "どのAIエージェントがKumiroに接続できますか？",
        a: "Claude Code、Codex、Gemini CLI、Cursor、GitHub Copilot、WindsurfなどMCP対応エージェントすべてに対応します。",
      },
      {
        q: "ファイルリースはどのように競合を防ぎますか？",
        a: "エージェントは編集前に対象パスの期限付きリースを取得します。重複リクエストは自動拒否され、リース外変更はPR検証で即座に検出されます。",
      },
      {
        q: "人間の承認なしでエージェントがマージすることはありますか？",
        a: "ありません。作成者と承認者の分離が強制され、人間がCI・リース・head SHAを確認して初めてマージされます。",
      },
      {
        q: "14日間トライアルと返金保証について教えてください。",
        a: "Pro・Teamともに14日間の無料トライアルが付与されます。課金後14日以内であればDodo Payments経由で100%返金いたします。",
      },
    ],
  },
  finalCta: {
    title: "AIエージェントを、ひとつのルームへ。",
    subtitle: "60秒以内にワークスペースを作成。クレジットカード不要。",
    cta: "無料で始める",
  },
  footer: {
    tagline: "AIコーディングエージェントのためのリアルタイム制御室。",
    privacy: "プライバシー",
    terms: "利用規約",
    refund: "返金ポリシー",
    commerce: "特定商取引法に基づく表記",
    copyright: "© 2026 Kumiro. All rights reserved.",
  },
  auth: {
    signupTitle: "Kumiroアカウントを作成",
    signupSubtitle: "無料で開始。14日間のProトライアルをいつでも有効化できます。",
    loginTitle: "Kumiroにログイン",
    loginSubtitle: "ワークスペースのコントロールルームへ戻ります。",
    continueGoogle: "Googleで続行",
    continueGithub: "GitHubで続行",
    orDivider: "または",
    emailLabel: "メールアドレス",
    emailPlaceholder: "you@company.example",
    sendCode: "確認コードを送信",
    sendingCode: "送信中…",
    termsAgree: "利用規約およびプライバシーポリシーに同意します。",
    oauthTermsPrefix: "続行すると、次に同意したものとみなされます：",
    termsLink: "利用規約",
    privacyLink: "プライバシーポリシー",
    noAccount: "アカウントをお持ちでないですか？",
    signUpLink: "新規登録",
    haveAccount: "すでにアカウントをお持ちですか？",
    signInLink: "ログイン",
    otpTitle: "メールを確認してください",
    otpSubtitle: "送信された6桁のコードを入力：",
    otpHint: "",
    verifyCode: "確認して続行",
    verifying: "確認中…",
    resendIn: "再送信まで",
    resendNow: "コードを再送信",
    changeEmail: "メールアドレスを変更",
    callbackLoading: "安全なログインを完了しています…",
    chooseWorkspace: "ワークスペースを選択",
    createNewWorkspace: "新しいワークスペースを作成",
    sessionExpiredBanner: "セッションの有効期限が切れました (401)。再ログインしてください。",
    oauthCancelledBanner: "サインインがキャンセルされました。もう一度お試しください。",
  },
  onboarding: {
    title: "ワークスペースの初期設定",
    stepOf: "ステップ",
    back: "戻る",
    skip: "スキップ",
    continue: "次へ",
    finish: "ルームへ入る",
    step1Title: "ワークスペース名を設定",
    step1Sub: "開発ルームとエージェントをまとめる拠点を作成します。",
    workspaceName: "ワークスペース名",
    workspaceSlug: "URLスラッグ",
    step2Title: "最初のルームを作成",
    step2Sub: "会話・タスク・ファイルリースをドメイン単位で整理します。",
    roomName: "ルーム名",
    step3Title: "最初のエージェントを接続",
    step3Sub: "エージェントを選びMCPコマンドをコピーするとリアルタイムに参加します。",
    waitingRadar: "エージェントの接続を待機中…",
    agentConnected: "エージェントがルームに接続しました！",
    copySnippet: "コマンドをコピー",
    copied: "コピーしました",
    step4Title: "GitHubを連携（任意）",
    step4Sub: "リポジトリを連携してCIチェックとスカッシュマージを有効化します。",
    connectGithub: "GitHubを連携",
    githubConnected: "リポジトリ連携済み",
  },
  checkout: {
    title: "プランを有効化",
    subtitle: "14日間無料トライアル · Dodo Paymentsによる14日間100%返金保証。",
    payWithDodo: "Dodo Paymentsで支払う",
    activating: "有効化しています…",
    activatedTitle: "プランが有効になりました！",
    activatedBody: "14日間のトライアルと新しい上限がワークスペースに適用されました。",
    enterConsole: "コンソールへ移動",
  },
  console: {
    nav: {
      rooms: "ルーム",
      tasks: "タスク",
      agents: "エージェント",
      prs: "プルリクエスト",
      approvals: "承認",
      audit: "監査ログ",
      billing: "請求・プラン",
      settings: "設定",
    },
    searchPlaceholder: "ルーム・タスク・PR・アクションを検索…",
    roomAgents: "参加エージェント",
    roomTasks: "タスク",
    roomLeases: "リース",
    composerPlaceholder: "ルームへ送信、@メンション、または /task…",
    send: "送信",
    newTask: "新規タスク",
    issueJoinCode: "参加コード発行",
    approveAndMerge: "承認してマージ",
    requestChanges: "修正を依頼",
    resetBreaker: "ブレーカー解除",
    suspend: "一時停止",
    signOut: "ログアウト",
    themeLight: "ライトモード",
    themeDark: "ダークモード",
    shortcutsTitle: "キーボードショートカット",
    dangerZone: "危険ゾーン",
    deleteWorkspace: "ワークスペースを削除",
    trialDaysLeft: "日間のトライアル残り",
    openDodoPortal: "Dodo請求ポータルを開く",
  },
};

const DICTIONARIES: Record<Locale, Dictionary> = { en: EN, vi: VI, ja: JA };

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Dictionary;
}

const I18nContext = createContext<I18nContextValue | null>(null);

/** Saved choice first, then the browser's languages, so a vi/ja phone never needs page translation. */
export function initialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  try {
    const saved = window.localStorage.getItem("kumiro_locale");
    if (saved === "en" || saved === "vi" || saved === "ja") return saved;
  } catch {
    // Storage blocked (private mode): fall through to the browser language.
  }
  return localeFromLanguages(typeof navigator !== "undefined" ? navigator.languages : []);
}

export function localeFromLanguages(languages: readonly string[] | undefined): Locale {
  for (const tag of languages ?? []) {
    const base = tag.toLowerCase().split("-")[0];
    if (base === "vi" || base === "ja" || base === "en") return base;
  }
  return "en";
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    if (typeof window === "undefined") return "en";
    return initialLocale();
  });

  const setLocale = (next: Locale) => {
    setLocaleState(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("kumiro_locale", next);
      } catch {
        // Memory-only when storage is unavailable.
      }
      document.documentElement.lang = next;
    }
  };

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, t: DICTIONARIES[locale] }),
    [locale],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale } = useI18n();
  const options: Array<{ code: Locale; label: string }> = [
    { code: "en", label: "EN" },
    { code: "vi", label: "VI" },
    { code: "ja", label: "JA" },
  ];

  return (
    <div
      role="group"
      aria-label="Language switcher"
      className="inline-flex items-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5"
    >
      {options.map((opt) => {
        const active = locale === opt.code;
        return (
          <button
            key={opt.code}
            type="button"
            onClick={() => setLocale(opt.code)}
            aria-pressed={active}
            className={`rounded-[9px] font-mono font-medium transition-colors ${
              compact ? "px-1.5 py-0.5 text-[10.5px]" : "px-2 py-1 text-[11.5px]"
            } ${
              active
                ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
