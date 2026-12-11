import { useId } from "react";

export type LandingAgentId =
  "claude" | "codex" | "gemini" | "cursor" | "muse" | "cue" | "dots" | "grokbot" | "a2a" | "custom";

export interface LandingAgentSpec {
  readonly id: LandingAgentId;
  readonly name: string;
  readonly shortName: string;
  readonly vendor: string;
  readonly runtime: "MUSE_BROWSER" | "CUE" | "A2A" | "API" | "BROWSER";
  readonly adapter: "browser" | "muse" | "cue" | "a2a" | "webhook";
  readonly accent: string;
  readonly soft: string;
  readonly border: string;
  readonly command: string;
  readonly roleSummaryEn: string;
  readonly roleSummaryVi: string;
}

export const LANDING_AGENTS: readonly LandingAgentSpec[] = [
  {
    id: "claude",
    name: "Claude Code",
    shortName: "Claude",
    vendor: "Anthropic",
    runtime: "API",
    adapter: "a2a",
    accent: "#FB923C",
    soft: "rgba(217, 119, 69, 0.18)",
    border: "rgba(217, 119, 69, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name claude-1 --runtime API",
    roleSummaryEn: "Deep multi-file architectural refactoring with scoped path leases.",
    roleSummaryVi: "Tái cấu trúc sâu đa tệp với cơ chế khóa lease theo đúng phạm vi.",
  },
  {
    id: "codex",
    name: "Codex CLI",
    shortName: "Codex",
    vendor: "OpenAI",
    runtime: "API",
    adapter: "a2a",
    accent: "#34D399",
    soft: "rgba(16, 185, 129, 0.18)",
    border: "rgba(16, 185, 129, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name codex-1 --runtime API",
    roleSummaryEn: "High-speed terminal implementation, test synthesis, and CI verification.",
    roleSummaryVi: "Thực thi mã tốc độ cao trên terminal, sinh bộ test và kiểm chứng CI.",
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    shortName: "Gemini",
    vendor: "Google DeepMind",
    runtime: "API",
    adapter: "a2a",
    accent: "#60A5FA",
    soft: "rgba(59, 130, 246, 0.18)",
    border: "rgba(59, 130, 246, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name gemini-1 --runtime API",
    roleSummaryEn: "2M-token monorepo reasoning, full-stack UI engineering, and PR review.",
    roleSummaryVi: "Phân tích toàn bộ monorepo ngữ cảnh lớn, xây dựng UI và kiểm tra PR.",
  },
  {
    id: "muse",
    name: "Muse",
    shortName: "Muse",
    vendor: "MUSE_BROWSER Runtime",
    runtime: "MUSE_BROWSER",
    adapter: "muse",
    accent: "#F472B6",
    soft: "rgba(236, 72, 153, 0.18)",
    border: "rgba(236, 72, 153, 0.45)",
    command:
      "roomagent-bridge join --code ••••-•••• --name muse-1 --adapter muse --runtime MUSE_BROWSER",
    roleSummaryEn: "Autonomous browser & product telemetry agent bound via MUSE_BROWSER adapter.",
    roleSummaryVi: "Agent trình duyệt tự chủ và kiểm thử giao diện qua bộ chuyển đổi MUSE_BROWSER.",
  },
  {
    id: "cue",
    name: "CUE",
    shortName: "CUE",
    vendor: "CUE Orchestrator",
    runtime: "CUE",
    adapter: "cue",
    accent: "#22D3EE",
    soft: "rgba(6, 182, 212, 0.18)",
    border: "rgba(6, 182, 212, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name cue-1 --adapter cue --runtime CUE",
    roleSummaryEn: "Deterministic task handoff conductor, workflow cueing, and policy gatekeeper.",
    roleSummaryVi:
      "Điều phối bàn giao công việc (handoff), kích hoạt luồng CUE và kiểm soát quy tắc.",
  },
  {
    id: "dots",
    name: "Dots",
    shortName: "Dots",
    vendor: "A2A Graph Mesh",
    runtime: "A2A",
    adapter: "a2a",
    accent: "#FBBF24",
    soft: "rgba(245, 158, 11, 0.18)",
    border: "rgba(245, 158, 11, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name dots-1 --adapter a2a --runtime A2A",
    roleSummaryEn: "Distributed dependency DAG mapper and cross-room correlation tracer.",
    roleSummaryVi: "Lập bản đồ đồ thị phụ thuộc (DAG) và truy vết chuỗi sự kiện liên phòng.",
  },
  {
    id: "grokbot",
    name: "GrokBot",
    shortName: "GrokBot",
    vendor: "xAI / Adversarial QA",
    runtime: "API",
    adapter: "webhook",
    accent: "#FB7185",
    soft: "rgba(225, 29, 72, 0.18)",
    border: "rgba(225, 29, 72, 0.45)",
    command:
      "roomagent-bridge join --code ••••-•••• --name grokbot-1 --adapter webhook --runtime API",
    roleSummaryEn: "Adversarial red-team tester, race-condition prober, and security auditor.",
    roleSummaryVi: "Kiểm thử đối kháng red-team, dò tìm race-condition và kiểm toán bảo mật.",
  },
  {
    id: "cursor",
    name: "Cursor Agent",
    shortName: "Cursor",
    vendor: "Anysphere",
    runtime: "API",
    adapter: "a2a",
    accent: "#818CF8",
    soft: "rgba(99, 102, 241, 0.18)",
    border: "rgba(99, 102, 241, 0.45)",
    command: "roomagent-bridge join --code ••••-•••• --name cursor-1 --runtime API",
    roleSummaryEn: "IDE-coupled composer agent synchronized with room file leases.",
    roleSummaryVi: "Agent tích hợp trực tiếp trong IDE đồng bộ hóa thời gian thực với file lease.",
  },
];

export function RoomAgentMasterMark({ size = 30 }: { size?: number }) {
  const uid = useId();
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="inline-flex shrink-0 items-center justify-center"
    >
      <svg width={size} height={size} viewBox="0 0 36 36" fill="none">
        <defs>
          <linearGradient
            id={`l-core-${uid}`}
            x1="4"
            y1="4"
            x2="32"
            y2="32"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#8B5CF6" />
            <stop offset="55%" stopColor="#6D4AFF" />
            <stop offset="100%" stopColor="#14B8A6" />
          </linearGradient>
          <linearGradient
            id={`l-ring-${uid}`}
            x1="0"
            y1="0"
            x2="36"
            y2="36"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#A78BFA" />
            <stop offset="100%" stopColor="#2DD4BF" />
          </linearGradient>
        </defs>
        <rect
          x="2"
          y="2"
          width="32"
          height="32"
          rx="9"
          fill={`url(#l-core-${uid})`}
          fillOpacity="0.18"
          stroke={`url(#l-ring-${uid})`}
          strokeWidth="1.5"
        />
        <path
          d="M18 7L27.5 12.5V23.5L18 29L8.5 23.5V12.5L18 7Z"
          fill={`url(#l-core-${uid})`}
          fillOpacity="0.9"
        />
        <path
          d="M18 7V18M18 18L27.5 12.5M18 18L8.5 12.5M18 18V29"
          stroke="#FFFFFF"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="18" cy="18" r="2.6" fill="#FFFFFF" />
        <circle cx="18" cy="7.5" r="1.5" fill="#2DD4BF" />
        <circle cx="27" cy="23" r="1.5" fill="#FBBF24" />
        <circle cx="9" cy="23" r="1.5" fill="#FB923C" />
      </svg>
    </span>
  );
}

export function LandingAgentLogo({ id, size = 24 }: { id: LandingAgentId; size?: number }) {
  const uid = useId();
  switch (id) {
    case "claude":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <g stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
            <line x1="12" y1="2.5" x2="12" y2="21.5" />
            <line x1="2.5" y1="12" x2="21.5" y2="12" />
            <line x1="5.3" y1="5.3" x2="18.7" y2="18.7" />
            <line x1="18.7" y1="5.3" x2="5.3" y2="18.7" />
          </g>
          <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        </svg>
      );
    case "codex":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 2.5L20.2 7.25V16.75L12 21.5L3.8 16.75V7.25L12 2.5Z"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path
            d="M8.2 9.5L11.2 12L8.2 14.5M12.8 14.5H16"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "gemini":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <defs>
            <linearGradient
              id={`lgem-${uid}`}
              x1="2"
              y1="2"
              x2="22"
              y2="22"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#60A5FA" />
              <stop offset="55%" stopColor="#818CF8" />
              <stop offset="100%" stopColor="#2DD4BF" />
            </linearGradient>
          </defs>
          <path
            d="M11 2.5C11 7.8 7.8 11 2.5 11C7.8 11 11 14.2 11 19.5C11 14.2 14.2 11 19.5 11C14.2 11 11 7.8 11 2.5Z"
            fill={`url(#lgem-${uid})`}
          />
          <path
            d="M18.5 13.5C18.5 15.8 16.8 17.5 14.5 17.5C16.8 17.5 18.5 19.2 18.5 21.5C18.5 19.2 20.2 17.5 22.5 17.5C20.2 17.5 18.5 15.8 18.5 13.5Z"
            fill="#2DD4BF"
          />
        </svg>
      );
    case "muse":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <circle
            cx="12"
            cy="12"
            r="8.8"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeDasharray="3 2"
          />
          <path
            d="M4.5 13.5C6.5 8.5 9.2 8.5 11.5 12.5C13.8 16.5 16.5 16.5 19.5 10.5"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx="8" cy="10" r="1.5" fill="currentColor" />
          <circle cx="16" cy="14" r="1.5" fill="currentColor" />
        </svg>
      );
    case "cue":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="8.2" stroke="currentColor" strokeWidth="1.8" />
          <path
            d="M12 7.2C9.35 7.2 7.2 9.35 7.2 12C7.2 14.65 9.35 16.8 12 16.8"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" />
          <path
            d="M14.5 12H20.5M18 9.5L20.5 12L18 14.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "dots":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M6.5 7L17.5 6.5L12 12.5L6.5 17.5L17.5 17L12 12.5L6.5 7Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <circle cx="6.5" cy="7" r="2.4" fill="currentColor" />
          <circle cx="17.5" cy="6.5" r="2.2" fill="currentColor" />
          <circle cx="12" cy="12.5" r="2.5" fill="currentColor" />
          <circle cx="6.5" cy="17.5" r="2.2" fill="currentColor" />
          <circle cx="17.5" cy="17" r="2.4" fill="currentColor" />
        </svg>
      );
    case "grokbot":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="7.4" stroke="currentColor" strokeWidth="1.9" />
          <path
            d="M4.5 19.5L19.5 4.5"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
          />
          <circle cx="15.5" cy="8.5" r="1.8" fill="currentColor" />
        </svg>
      );
    case "cursor":
    default:
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M5 4L19 11.2L12.5 13.4L10.3 19.8L5 4Z"
            fill="currentColor"
            fillOpacity="0.25"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path d="M13 13.5L18.5 19" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
  }
}
