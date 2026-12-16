import { createElement as h } from "react";
import { tokens } from "../../brand/src/tokens";

/** Accessible Kumiro room mark, shared by pre-rendered and client surfaces. */
export function BrandMark({ size = 26 }: { size?: number }) {
  return h(
    "svg",
    { width: size, height: size, viewBox: "0 0 64 64", role: "img", "aria-label": "Kumiro" },
    h("rect", { width: 64, height: 64, rx: 16, fill: tokens.indigo }),
    h("path", {
      d: "M19 46V18m25 0L27 32l17 14",
      fill: "none",
      stroke: tokens.cream,
      strokeWidth: 6,
      strokeLinecap: "round",
      strokeLinejoin: "round",
    }),
    h("circle", { cx: 49, cy: 15, r: 5, fill: tokens.coral }),
  );
}
