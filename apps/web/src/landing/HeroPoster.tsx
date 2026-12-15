export function HeroPoster() {
  return (
    <svg aria-hidden="true" viewBox="0 0 600 420" className="v8-hero-poster" fill="none">
      {[
        [-14, 220, 86],
        [18, 185, 74],
        [6, 250, 96],
        [-32, 180, 110],
      ].map(([angle, rx, ry], i) => (
        <ellipse
          key={i}
          cx="300"
          cy="210"
          rx={rx}
          ry={ry}
          stroke={["#d97757", "#afa8ff", "#60a5fa", "#b7acff"][i]}
          strokeOpacity="0.4"
          transform={`rotate(${angle} 300 210)`}
        />
      ))}
      <polygon
        points="300,126 368,166 368,254 300,294 232,254 232,166"
        fill="#15142f"
        stroke="#afa8ff"
        strokeWidth="2"
      />
      <path
        d="M300 126v168m-68-128 136 88m0-88-136 88M232 166l68 44 68-44m-136 88 68-44 68 44"
        stroke="#afa8ff"
        strokeOpacity="0.6"
      />
      <polygon
        points="300,162 338,210 300,258 262,210"
        fill="#afa8ff"
        fillOpacity="0.4"
        stroke="#d7d3ff"
      />
      <circle cx="115" cy="186" r="10" fill="#d97757" />
      <circle cx="485" cy="176" r="10" fill="#afa8ff" />
      <circle cx="442" cy="285" r="10" fill="#60a5fa" />
      <circle cx="164" cy="272" r="9" fill="#b7acff" />
    </svg>
  );
}
