import { agentPalette, themes, tokens } from "../../../../packages/brand/src/tokens";

const ORBIT_STROKES = [
  agentPalette.claude.accent,
  agentPalette.codex.accent,
  agentPalette.gemini.accent,
  agentPalette.cursor.accent,
] as const;

export function HeroPoster() {
  return (
    <svg aria-hidden="true" viewBox="0 0 600 420" className="v8-hero-poster" fill="none">
      {(
        [
          [-14, 220, 86],
          [18, 185, 74],
          [6, 250, 96],
          [-32, 180, 110],
        ] as const
      ).map(([angle, rx, ry], i) => (
        <ellipse
          key={i}
          cx="300"
          cy="210"
          rx={rx}
          ry={ry}
          stroke={ORBIT_STROKES[i]}
          strokeOpacity="0.32"
          strokeWidth="1.25"
          transform={`rotate(${angle} 300 210)`}
        />
      ))}
      <polygon
        points="300,126 368,166 368,254 300,294 232,254 232,166"
        fill={themes.light.surface}
        stroke={tokens.cobalt}
        strokeWidth="2"
      />
      <path
        d="M300 126v168m-68-128 136 88m0-88-136 88M232 166l68 44 68-44m-136 88 68-44 68 44"
        stroke={tokens.cobalt}
        strokeOpacity="0.32"
      />
      <polygon
        points="300,162 338,210 300,258 262,210"
        fill={tokens.cyanPrism}
        fillOpacity="0.2"
        stroke={tokens.cyanPrism}
        strokeWidth="1.5"
      />
      <circle cx="115" cy="186" r="10" fill={agentPalette.claude.accent} />
      <circle cx="485" cy="176" r="10" fill={agentPalette.codex.accent} />
      <circle cx="442" cy="285" r="10" fill={agentPalette.gemini.accent} />
      <circle cx="164" cy="272" r="9" fill={agentPalette.cursor.accent} />
    </svg>
  );
}
