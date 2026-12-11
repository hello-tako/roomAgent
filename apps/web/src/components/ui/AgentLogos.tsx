import { useId } from "react";
import {
  AGENT_BRAND_CATALOG,
  resolveAgentBrand,
  type AgentBrandId,
  type AgentBrandSpec,
} from "../../lib/agent-brands";

/**
 * Bespoke roomAgent master brand mark:
 * An isometric Nexus Cube inside an orbital control ring with a glowing violet-cyan core.
 */
export function RoomAgentBrandLogo({
  size = 28,
  animated = true,
}: {
  size?: number;
  animated?: boolean;
}) {
  const uid = useId();
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size }}
      className="relative inline-flex shrink-0 items-center justify-center select-none"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 36 36"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient
            id={`ra-core-${uid}`}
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
            id={`ra-ring-${uid}`}
            x1="0"
            y1="0"
            x2="36"
            y2="36"
            gradientUnits="userSpaceOnUse"
          >
            <stop offset="0%" stopColor="#A78BFA" stopOpacity="0.95" />
            <stop offset="100%" stopColor="#2DD4BF" stopOpacity="0.85" />
          </linearGradient>
        </defs>
        {/* Outer precision rounded squircle */}
        <rect
          x="2"
          y="2"
          width="32"
          height="32"
          rx="9"
          fill={`url(#ra-core-${uid})`}
          fillOpacity="0.16"
          stroke={`url(#ra-ring-${uid})`}
          strokeWidth="1.5"
        />
        {/* Isometric control room hexagon */}
        <path
          d="M18 7L27.5 12.5V23.5L18 29L8.5 23.5V12.5L18 7Z"
          fill={`url(#ra-core-${uid})`}
          fillOpacity="0.88"
        />
        {/* Inner room partitions & agent nodes */}
        <path
          d="M18 7V18M18 18L27.5 12.5M18 18L8.5 12.5M18 18V29"
          stroke="#FFFFFF"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity="0.92"
        />
        <circle
          cx="18"
          cy="18"
          r="2.6"
          fill="#FFFFFF"
          className={animated ? "animate-pulse" : ""}
        />
        <circle cx="18" cy="7.5" r="1.5" fill="#2DD4BF" />
        <circle cx="27" cy="23" r="1.5" fill="#FBBF24" />
        <circle cx="9" cy="23" r="1.5" fill="#FB923C" />
      </svg>
    </span>
  );
}

/**
 * Canonical SVG vector emblem for every AI agent in the roomAgent ecosystem:
 * - Claude Code: Warm Terracotta 12-ray sunburst asterisk spark
 * - Codex CLI: Emerald hexagonal terminal prism with `>_` prompt
 * - Gemini CLI: Twin four-point celestial star with cyan-blue gradient
 * - Cursor Agent: Precision indigo vector cursor inside a code bracket frame
 * - Muse: Dual harmonic sine-wave ribbon & browser lens (MUSE_BROWSER)
 * - CUE: Precision cyan radar reticle with directional cue vector (CUE runtime)
 * - Dots: Interconnected golden constellation mesh nodes (A2A DAG)
 * - GrokBot: Crimson orbital slash horizon mark (Adversarial QA)
 * - A2A Bridge: Interlocking twin protocol rings
 * - Custom MCP: Isometric protocol plug & socket cube
 */
export function AgentBrandLogo({
  brand,
  size = 20,
  showBadgeBackground = true,
  className = "",
}: {
  brand: AgentBrandId | AgentBrandSpec;
  size?: number;
  showBadgeBackground?: boolean;
  className?: string;
}) {
  const uid = useId();
  const spec = typeof brand === "string" ? AGENT_BRAND_CATALOG[brand] : brand;
  const iconSize = showBadgeBackground ? Math.round(size * 0.64) : size;

  const glyph = renderAgentGlyph(spec.id, iconSize, uid);

  if (!showBadgeBackground) {
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size, color: spec.accentHex }}
        className={`inline-flex shrink-0 items-center justify-center ${className}`}
      >
        {glyph}
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        backgroundColor: spec.softRgba,
        borderColor: spec.borderRgba,
        color: spec.glowHex,
      }}
      className={`inline-flex shrink-0 items-center justify-center rounded-lg border shadow-xs transition-transform duration-150 ${className}`}
    >
      {glyph}
    </span>
  );
}

function renderAgentGlyph(id: AgentBrandId, size: number, uid: string) {
  switch (id) {
    case "claude":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          {/* Anthropic/Claude-inspired multi-ray burst */}
          <g stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
            <line x1="12" y1="2.5" x2="12" y2="21.5" />
            <line x1="2.5" y1="12" x2="21.5" y2="12" />
            <line x1="5.3" y1="5.3" x2="18.7" y2="18.7" />
            <line x1="18.7" y1="5.3" x2="5.3" y2="18.7" />
            <line x1="7.5" y1="3.4" x2="16.5" y2="20.6" strokeWidth="1.5" />
            <line x1="20.6" y1="7.5" x2="3.4" y2="16.5" strokeWidth="1.5" />
          </g>
          <circle cx="12" cy="12" r="2.6" fill="currentColor" />
        </svg>
      );

    case "codex":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          {/* OpenAI Codex hexagonal terminal node */}
          <path
            d="M12 2.5L20.2 7.25V16.75L12 21.5L3.8 16.75V7.25L12 2.5Z"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <path
            d="M8.2 9.5L11.2 12L8.2 14.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line
            x1="12.8"
            y1="14.5"
            x2="16"
            y2="14.5"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );

    case "gemini":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <defs>
            <linearGradient
              id={`gem-${uid}`}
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
          {/* Twin 4-point Gemini star */}
          <path
            d="M11 2.5C11 7.8 7.8 11 2.5 11C7.8 11 11 14.2 11 19.5C11 14.2 14.2 11 19.5 11C14.2 11 11 7.8 11 2.5Z"
            fill={`url(#gem-${uid})`}
          />
          <path
            d="M18.5 13.5C18.5 15.8 16.8 17.5 14.5 17.5C16.8 17.5 18.5 19.2 18.5 21.5C18.5 19.2 20.2 17.5 22.5 17.5C20.2 17.5 18.5 15.8 18.5 13.5Z"
            fill="#2DD4BF"
          />
        </svg>
      );

    case "cursor":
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

    case "muse":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          {/* Muse harmonic wave + browser aperture */}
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
          {/* CUE precision orchestration radar reticle */}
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
          {/* Dots interconnected graph mesh */}
          <path
            d="M6.5 7L17.5 6.5L12 12.5L6.5 17.5L17.5 17L12 12.5L6.5 7Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <circle cx="6.5" cy="7" r="2.5" fill="currentColor" />
          <circle cx="17.5" cy="6.5" r="2.3" fill="currentColor" />
          <circle cx="12" cy="12.5" r="2.6" fill="currentColor" />
          <circle cx="6.5" cy="17.5" r="2.3" fill="currentColor" />
          <circle cx="17.5" cy="17" r="2.5" fill="currentColor" />
        </svg>
      );

    case "grokbot":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          {/* GrokBot orbital slash & eclipse ring */}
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

    case "a2a":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <circle cx="9.2" cy="12" r="5.5" stroke="currentColor" strokeWidth="1.9" />
          <circle cx="14.8" cy="12" r="5.5" stroke="currentColor" strokeWidth="1.9" />
        </svg>
      );

    case "custom":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
          <path
            d="M12 3L20 7.5V16.5L12 21L4 16.5V7.5L12 3Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <path d="M12 3V12M12 12L20 7.5M12 12L4 7.5" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      );
  }
}

export function resolveAndRenderAgentLogo({
  displayName,
  employeeId,
  size = 22,
}: {
  displayName?: string | null;
  employeeId?: string | null;
  size?: number;
}) {
  const brand = resolveAgentBrand(displayName, employeeId);
  return <AgentBrandLogo brand={brand} size={size} />;
}
