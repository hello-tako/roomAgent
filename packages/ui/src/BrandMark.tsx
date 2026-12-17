import { createElement as h, useId, type SVGProps } from "react";
import { tokens } from "../../brand/src/tokens";

export interface BrandMarkProps {
  size?: number;
  decorative?: boolean;
  className?: string;
}

/** Accessible Kumiro Convergence Prism mark, shared by pre-rendered and client surfaces. */
export function BrandMark({ size = 26, decorative = false, className }: BrandMarkProps) {
  const uid = useId().replace(/:/g, "");
  const bgId = `km-bm-bg-${uid}`;
  const glowId = `km-bm-glow-${uid}`;
  const wingId = `km-bm-wing-${uid}`;
  const coreId = `km-bm-core-${uid}`;

  const svgProps: SVGProps<SVGSVGElement> = {
    width: size,
    height: size,
    viewBox: "0 0 64 64",
    fill: "none",
    ...(decorative ? { "aria-hidden": true } : { role: "img", "aria-label": "Kumiro" }),
    ...(className ? { className } : {}),
  };

  return h(
    "svg",
    svgProps,
    h(
      "defs",
      null,
      h(
        "linearGradient",
        { id: bgId, x1: 6, y1: 4, x2: 58, y2: 60, gradientUnits: "userSpaceOnUse" },
        h("stop", { offset: "0%", stopColor: tokens.cobaltBright }),
        h("stop", { offset: "52%", stopColor: tokens.cobalt }),
        h("stop", { offset: "100%", stopColor: tokens.cobaltDeep }),
      ),
      h(
        "radialGradient",
        { id: glowId, cx: "76%", cy: "18%", r: "60%" },
        h("stop", { offset: "0%", stopColor: tokens.cyanIce, stopOpacity: 0.34 }),
        h("stop", { offset: "100%", stopColor: tokens.cobalt, stopOpacity: 0 }),
      ),
      h(
        "linearGradient",
        { id: wingId, x1: 51, y1: 15, x2: 29, y2: 33, gradientUnits: "userSpaceOnUse" },
        h("stop", { offset: "0%", stopColor: tokens.cyanGlow }),
        h("stop", { offset: "100%", stopColor: tokens.cyanIce }),
      ),
      h(
        "linearGradient",
        { id: coreId, x1: 24, y1: 27, x2: 34, y2: 37, gradientUnits: "userSpaceOnUse" },
        h("stop", { offset: "0%", stopColor: tokens.cyanIce }),
        h("stop", { offset: "100%", stopColor: tokens.cyanPrism }),
      ),
    ),
    h("rect", { width: 64, height: 64, rx: 16, fill: `url(#${bgId})` }),
    h("rect", { width: 64, height: 64, rx: 16, fill: `url(#${glowId})` }),
    h("rect", {
      x: 0.75,
      y: 0.75,
      width: 62.5,
      height: 62.5,
      rx: 15.25,
      stroke: tokens.white,
      strokeOpacity: 0.2,
      strokeWidth: 1.5,
    }),
    h("rect", { x: 13, y: 15, width: 8, height: 34, rx: 2.5, fill: tokens.white }),
    h("path", {
      d: "M41 15H49.1C50.1 15 50.6 15.4 49.9 16.1L34 32L29 27L41 15Z",
      fill: `url(#${wingId})`,
    }),
    h("path", {
      d: "M29 37L34 32L49.9 47.9C50.6 48.6 50.1 49 49.1 49H41L29 37Z",
      fill: tokens.white,
    }),
    h("path", {
      d: "M29 37L34 32L37.5 35.5L32.5 40.5L29 37Z",
      fill: tokens["indigo-200"],
      fillOpacity: 0.52,
    }),
    h("path", { d: "M24 32L29 27L34 32L29 37L24 32Z", fill: `url(#${coreId})` }),
    h("path", { d: "M26.6 32L29 29.6L31.4 32L29 34.4L26.6 32Z", fill: tokens.white }),
  );
}
