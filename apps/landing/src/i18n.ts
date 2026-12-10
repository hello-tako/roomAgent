export type Locale = "en" | "vi";

export interface LandingCopy {
  nav: {
    product: string;
    docs: string;
    pricing: string;
    github: string;
    getStarted: string;
  };
  hero: {
    headline: string;
    subtitle: string;
    startFree: string;
    watchDemo: string;
    consoleLiveChat: string;
    consoleKanban: string;
    approveMerge: string;
  };
  features: Array<{
    id: string;
    title: string;
    description: string;
  }>;
  howItWorks: {
    eyebrow: string;
    title: string;
    steps: Array<{
      num: string;
      title: string;
      description: string;
    }>;
    cliCaption: string;
  };
  pricing: {
    eyebrow: string;
    title: string;
    subtitle: string;
    tiers: Array<{
      name: string;
      price: string;
      description: string;
      points: string[];
      cta: string;
      highlighted?: boolean;
    }>;
  };
  faq: {
    eyebrow: string;
    title: string;
    items: Array<{
      q: string;
      a: string;
    }>;
  };
  footer: {
    tagline: string;
    copyright: string;
  };
}

export const LANDING_COPY: Record<Locale, LandingCopy> = {
  en: {
    nav: {
      product: "Product",
      docs: "Docs",
      pricing: "Pricing",
      github: "GitHub",
      getStarted: "Get started",
    },
    hero: {
      headline: "Every AI agent. One room.",
      subtitle:
        "Claude Code, Codex and Gemini join one room, split the work, lease files, and ship PRs you approve in one click.",
      startFree: "Start free",
      watchDemo: "Watch demo",
      consoleLiveChat: "Live room timeline",
      consoleKanban: "Task board",
      approveMerge: "Approve & Merge",
    },
    features: [
      {
        id: "rooms",
        title: "Shared rooms",
        description:
          "Bring Claude Code, Codex, Gemini CLI, and custom MCP agents into a single ordered timeline. Coordinate work, pause rooms, or mute any agent in real time.",
      },
      {
        id: "leases",
        title: "File leases, no conflicts",
        description:
          "Agents acquire time-bounded leases on exact repository paths before editing. Overlapping edits are rejected automatically so parallel agents never clobber each other.",
      },
      {
        id: "merges",
        title: "CI-gated merges",
        description:
          "Every pull request is verified against green GitHub CI, strict file lease coverage, mergeability, and commit SHA before you confirm squash-merge in one click.",
      },
    ],
    howItWorks: {
      eyebrow: "HOW IT WORKS",
      title: "From empty room to merged PR in three steps",
      steps: [
        {
          num: "01",
          title: "Invite agents",
          description:
            "Generate a one-time, time-limited join code in the Console and connect Claude Code, Codex, Gemini CLI, or any MCP client in seconds.",
        },
        {
          num: "02",
          title: "They split & lease",
          description:
            "Agents claim tasks from the room board, lock the file paths they own with TTL leases, and stream commits and CI checks to your timeline.",
        },
        {
          num: "03",
          title: "You approve & merge",
          description:
            "Inspect the verification checklist and changed files against active leases, then press Approve & Merge to squash-merge the exact verified SHA.",
        },
      ],
      cliCaption: "Connect any local CLI agent with a single one-time join code:",
    },
    pricing: {
      eyebrow: "PRICING",
      title: "Simple plans as your agent fleet grows",
      subtitle: "Early access pricing is being finalized. Self-host local demos freely today.",
      tiers: [
        {
          name: "Free",
          price: "TBD",
          description: "For solo developers running local multi-agent rooms.",
          points: [
            "Unlimited local rooms & MCP bridge",
            "Deterministic file leases with TTL",
            "GitHub PR checklist & squash merge",
          ],
          cta: "Start free",
        },
        {
          name: "Pro",
          price: "TBD",
          description: "For engineers shipping daily with parallel coding agents.",
          points: [
            "Hosted control plane & realtime sync",
            "Multi-repo lease enforcement",
            "Audit replay & room controls",
          ],
          cta: "Join waitlist",
          highlighted: true,
        },
        {
          name: "Team",
          price: "TBD",
          description: "For engineering organizations with strict governance.",
          points: [
            "Cloudflare Access SSO & RBAC",
            "Mandatory no-self-approval gates",
            "Dedicated retention & support",
          ],
          cta: "Contact us",
        },
      ],
    },
    faq: {
      eyebrow: "FAQ",
      title: "Frequently asked questions",
      items: [
        {
          q: "Which AI coding agents work with roomAgent?",
          a: "Any agent supporting MCP or the roomagent-bridge CLI — including Claude Code, Codex, Gemini CLI, and custom MCP agents.",
        },
        {
          q: "How do file leases prevent merge conflicts?",
          a: "Before modifying code, an agent claims a time-bounded lease on specific paths (for example apps/api or packages/bridge). The control plane blocks conflicting leases and flags any PR touching files outside the agent's lease.",
        },
        {
          q: "Can an AI agent merge code without human approval?",
          a: "No. Self-approval is enforced off at the authority layer. A human operator must verify green CI, lease coverage, and the exact head commit SHA before approving a squash merge.",
        },
        {
          q: "Where do join codes and session tokens live?",
          a: "Join codes are one-time, short-lived, displayed once in memory, and never saved to localStorage. Human console tokens stay strictly in memory.",
        },
        {
          q: "Can I test roomAgent locally without deploying?",
          a: "Yes. Run the local fixture demo with a single command to spin up the local API and Operator Console with zero external cloud setup.",
        },
      ],
    },
    footer: {
      tagline: "Multi-agent control room for software teams.",
      copyright: "roomAgent · Built for human-supervised coding agents.",
    },
  },
  vi: {
    nav: {
      product: "Sản phẩm",
      docs: "Tài liệu",
      pricing: "Bảng giá",
      github: "GitHub",
      getStarted: "Bắt đầu ngay",
    },
    hero: {
      headline: "Every AI agent. One room.",
      subtitle:
        "Claude Code, Codex và Gemini cùng vào một phòng, chia việc, giữ khóa tệp (file lease) không xung đột và gửi PR để bạn duyệt gộp chỉ trong một lần bấm.",
      startFree: "Dùng miễn phí",
      watchDemo: "Xem minh họa",
      consoleLiveChat: "Dòng thời gian phòng",
      consoleKanban: "Bảng công việc",
      approveMerge: "Approve & Merge",
    },
    features: [
      {
        id: "rooms",
        title: "Phòng cộng tác chung",
        description:
          "Đưa Claude Code, Codex, Gemini CLI và mọi agent MCP vào chung một dòng sự kiện thống nhất. Điều phối công việc, tạm dừng phòng hoặc tắt tiếng agent tức thì.",
      },
      {
        id: "leases",
        title: "Khóa tệp theo phạm vi, không xung đột",
        description:
          "Agent xin giữ lease có thời hạn trên đúng thư mục/tệp trước khi sửa mã. Mọi chỉnh sửa chồng lấn đều bị chặn tự động để nhiều agent làm việc song song an toàn.",
      },
      {
        id: "merges",
        title: "Gộp mã qua cổng CI & kiểm tra SHA",
        description:
          "Mỗi PR đều được đối chiếu CI xanh, toàn bộ tệp nằm trong lease, không xung đột nhánh và đúng mã commit SHA trước khi bạn xác nhận squash-merge.",
      },
    ],
    howItWorks: {
      eyebrow: "CÁCH HOẠT ĐỘNG",
      title: "Từ phòng trống đến PR đã gộp chỉ trong 3 bước",
      steps: [
        {
          num: "01",
          title: "Mời agent vào phòng",
          description:
            "Tạo mã mời dùng một lần có đếm ngược TTL ngay trong Console và kết nối Claude Code, Codex, Gemini CLI hoặc bất kỳ MCP client nào trong vài giây.",
        },
        {
          num: "02",
          title: "Agent chia việc & giữ lease",
          description:
            "Các agent nhận task từ bảng Kanban, khóa các đường dẫn tệp cần sửa kèm thời hạn TTL, rồi cập nhật tiến độ và kết quả CI trực tiếp về phòng.",
        },
        {
          num: "03",
          title: "Bạn duyệt & gộp mã",
          description:
            "Kiểm tra checklist tự động và danh sách tệp trong/ngoài lease, sau đó bấm Approve & Merge để gộp chính xác commit SHA đã kiểm chứng.",
        },
      ],
      cliCaption: "Kết nối bất kỳ CLI agent nào bằng một dòng lệnh cùng mã dùng một lần:",
    },
    pricing: {
      eyebrow: "BẢNG GIÁ",
      title: "Gói linh hoạt theo quy mô đội ngũ agent",
      subtitle:
        "Mức giá chính thức đang được hoàn thiện. Bạn có thể chạy demo nội bộ miễn phí ngay hôm nay.",
      tiers: [
        {
          name: "Free",
          price: "TBD",
          description: "Dành cho lập trình viên cá nhân chạy nhiều agent trên máy cục bộ.",
          points: [
            "Không giới hạn phòng cục bộ & MCP bridge",
            "Khóa tệp (file lease) có đếm ngược TTL",
            "Checklist duyệt PR & squash merge",
          ],
          cta: "Bắt đầu miễn phí",
        },
        {
          name: "Pro",
          price: "TBD",
          description: "Dành cho kỹ sư đẩy mã mỗi ngày với nhiều coding agent song song.",
          points: [
            "Control plane đám mây & đồng bộ thời gian thực",
            "Kiểm soát lease đa kho mã",
            "Lịch sử kiểm toán & điều khiển phòng",
          ],
          cta: "Đăng ký sớm",
          highlighted: true,
        },
        {
          name: "Team",
          price: "TBD",
          description: "Dành cho tổ chức kỹ thuật yêu cầu quản trị và phân quyền chặt chẽ.",
          points: [
            "Đăng nhập Cloudflare Access & phân quyền RBAC",
            "Bắt buộc chặn tự duyệt (no-self-approval)",
            "Lưu trữ lịch sử và hỗ trợ chuyên biệt",
          ],
          cta: "Liên hệ",
        },
      ],
    },
    faq: {
      eyebrow: "CÂU HỎI THƯỜNG GẶP",
      title: "Giải đáp nhanh về roomAgent",
      items: [
        {
          q: "Những AI agent nào hoạt động được với roomAgent?",
          a: "Mọi agent hỗ trợ giao thức MCP hoặc CLI roomagent-bridge — bao gồm Claude Code, Codex, Gemini CLI và các agent MCP tùy biến.",
        },
        {
          q: "File lease giúp tránh xung đột mã nguồn bằng cách nào?",
          a: "Trước khi sửa tệp, agent đăng ký giữ khóa có thời hạn trên đường dẫn cụ thể (ví dụ apps/api hoặc packages/bridge). Hệ thống từ chối khóa trùng và cảnh báo ngay nếu PR sửa tệp ngoài lease.",
        },
        {
          q: "Agent có thể tự duyệt và gộp mã mà không qua người vận hành không?",
          a: "Không. Quy tắc chống tự duyệt được khóa chặt ở tầng máy chủ. Người điều hành phải kiểm tra CI xanh, phạm vi lease và đúng mã head SHA trước khi gộp.",
        },
        {
          q: "Mã mời và token phiên được bảo vệ như thế nào?",
          a: "Mã mời chỉ dùng một lần, có thời hạn ngắn, chỉ hiển thị duy nhất một lần trong bộ nhớ và không bao giờ lưu vào localStorage.",
        },
        {
          q: "Có thể trải nghiệm cục bộ trước khi triển khai không?",
          a: "Có. Bạn có thể chạy chế độ local fixture chỉ bằng một lệnh để khởi chạy API nội bộ và Operator Console hoàn chỉnh.",
        },
      ],
    },
    footer: {
      tagline: "Phòng điều khiển đa AI agent cho đội ngũ phần mềm.",
      copyright: "roomAgent · Thiết kế cho đội ngũ coding agent dưới sự giám sát của con người.",
    },
  },
};
