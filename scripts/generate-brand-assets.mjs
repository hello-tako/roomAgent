import { createRequire } from "node:module";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { agentPalette, themes, tokens } from "../packages/brand/src/tokens.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = path.join(root, "packages/brand/assets");
const publicDir = path.join(root, "apps/web/public");
const output = path.join(publicDir, "brand");
const ogDir = path.join(publicDir, "og");

const require = createRequire(new URL("../apps/web/package.json", import.meta.url));
const { chromium } = require("@playwright/test");

function buildPrismMarkGroup(prefix) {
  return [
    `<defs>`,
    `<linearGradient id="${prefix}-bg" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0%" stop-color="${tokens.cobaltBright}" />`,
    `<stop offset="52%" stop-color="${tokens.cobalt}" />`,
    `<stop offset="100%" stop-color="${tokens.cobaltDeep}" />`,
    `</linearGradient>`,
    `<radialGradient id="${prefix}-glow" cx="76%" cy="18%" r="60%">`,
    `<stop offset="0%" stop-color="${tokens.cyanIce}" stop-opacity="0.34" />`,
    `<stop offset="100%" stop-color="${tokens.cobalt}" stop-opacity="0" />`,
    `</radialGradient>`,
    `<linearGradient id="${prefix}-wing" x1="51" y1="15" x2="29" y2="33" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0%" stop-color="${tokens.cyanGlow}" />`,
    `<stop offset="100%" stop-color="${tokens.cyanIce}" />`,
    `</linearGradient>`,
    `<linearGradient id="${prefix}-core" x1="24" y1="27" x2="34" y2="37" gradientUnits="userSpaceOnUse">`,
    `<stop offset="0%" stop-color="${tokens.cyanIce}" />`,
    `<stop offset="100%" stop-color="${tokens.cyanPrism}" />`,
    `</linearGradient>`,
    `</defs>`,
    `<rect width="64" height="64" rx="16" fill="url(#${prefix}-bg)" />`,
    `<rect width="64" height="64" rx="16" fill="url(#${prefix}-glow)" />`,
    `<rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15.25" stroke="${tokens.white}" stroke-opacity="0.2" stroke-width="1.5" />`,
    `<rect x="13" y="15" width="8" height="34" rx="2.5" fill="${tokens.white}" />`,
    `<path d="M41 15H49.1C50.1 15 50.6 15.4 49.9 16.1L34 32L29 27L41 15Z" fill="url(#${prefix}-wing)" />`,
    `<path d="M29 37L34 32L49.9 47.9C50.6 48.6 50.1 49 49.1 49H41L29 37Z" fill="${tokens.white}" />`,
    `<path d="M29 37L34 32L37.5 35.5L32.5 40.5L29 37Z" fill="${tokens["indigo-200"]}" fill-opacity="0.52" />`,
    `<path d="M24 32L29 27L34 32L29 37L24 32Z" fill="url(#${prefix}-core)" />`,
    `<path d="M26.6 32L29 29.6L31.4 32L29 34.4L26.6 32Z" fill="${tokens.white}" />`,
  ].join("");
}

function buildAppleTouchSvg() {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 180 180" fill="none" role="img" aria-label="Kumiro">`,
    `<g transform="scale(2.8125)">${buildPrismMarkGroup("km-apple")}</g>`,
    `</svg>`,
  ].join("\n");
}

function buildOgCardSvg({ id, badge, titleLine1, titleLine2, sub1, sub2, pillText }) {
  const c = themes.light;
  const badgeWidth = Math.max(256, Math.round(badge.length * 9.8 + 56));
  const pillWidth = Math.max(380, Math.round(pillText.length * 10.2 + 64));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" fill="none" role="img" aria-label="Kumiro">
  <defs>
    <radialGradient id="${id}-mesh-1" cx="18%" cy="14%" r="58%">
      <stop offset="0%" stop-color="${tokens.cobalt}" stop-opacity="0.13" />
      <stop offset="100%" stop-color="${c.bg}" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="${id}-mesh-2" cx="84%" cy="76%" r="54%">
      <stop offset="0%" stop-color="${tokens.cyanPrism}" stop-opacity="0.15" />
      <stop offset="100%" stop-color="${c.bg}" stop-opacity="0" />
    </radialGradient>
    <pattern id="${id}-grid" width="36" height="36" patternUnits="userSpaceOnUse">
      <path d="M 36 0 L 0 0 0 36" fill="none" stroke="${c.border}" stroke-width="1" stroke-opacity="0.65" />
    </pattern>
  </defs>
  <rect width="1200" height="630" fill="${c.bg}" />
  <rect width="1200" height="630" fill="url(#${id}-grid)" />
  <rect width="1200" height="630" fill="url(#${id}-mesh-1)" />
  <rect width="1200" height="630" fill="url(#${id}-mesh-2)" />

  <!-- Outer Specular Card Frame -->
  <rect x="40" y="36" width="1120" height="558" rx="28" fill="${c.surface}" stroke="${c.border}" stroke-width="1.5" />

  <!-- Brand Lockup Header -->
  <g transform="translate(84 82)">
    <g transform="scale(0.875)">${buildPrismMarkGroup(`${id}-mark`)}</g>
    <g transform="translate(72 2) scale(0.84)">
      <path fill="${c.text}" fill-rule="evenodd" clip-rule="evenodd" d="M2 14H8.6V30.2L22.6 14H31L17.4 29.8L32.2 50H23.6L12.6 34.4L8.6 38.8V50H2V14ZM38 24H44.4V38.6C44.4 42.8 46.8 45 50.6 45C54.6 45 57.6 42.4 57.6 37.4V24H64V50H57.8V46.2C56 49 52.8 50.8 48.6 50.8C42.2 50.8 38 46.6 38 39.4V24ZM72 24H78.2V27.6C79.8 24.8 82.8 23.2 86.4 23.2C90.4 23.2 93.4 25 94.8 28.2C96.8 24.9 100.1 23.2 104 23.2C110 23.2 113.8 27.2 113.8 33.8V50H107.6V35C107.6 31.1 105.4 28.9 102 28.9C98.5 28.9 96 31.3 96 35.4V50H89.8V35C89.8 31.1 87.6 28.9 84.3 28.9C80.8 28.9 78.2 31.3 78.2 35.4V50H72V24ZM122 24H128.4V50H122V24ZM136.5 24H142.7V28.4C144.3 25 147.4 23.4 151.6 23.4C152.7 23.4 153.7 23.5 154.5 23.8V30.1C153.5 29.8 152.4 29.7 151.1 29.7C146 29.7 142.9 32.5 142.9 37.8V50H136.5V24ZM172.2 23.2C180.4 23.2 186.4 29.1 186.4 37C186.4 44.9 180.4 50.8 172.2 50.8C164 50.8 158 44.9 158 37C158 29.1 164 23.2 172.2 23.2ZM172.2 28.9C167.6 28.9 164.4 32.3 164.4 37C164.4 41.7 167.6 45.1 172.2 45.1C176.8 45.1 180 41.7 180 37C180 32.3 176.8 28.9 172.2 28.9Z" />
      <path d="M125.2 12.2L129 16L125.2 19.8L121.4 16L125.2 12.2Z" fill="${tokens.cobalt}" />
    </g>
    <g transform="translate(260 12)">
      <rect width="${badgeWidth}" height="32" rx="16" fill="${c.accentSoft}" stroke="${c.accentBorder}" stroke-width="1" />
      <circle cx="18" cy="16" r="4" fill="${tokens.cyanPrism}" />
      <text x="32" y="21" fill="${c.accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12.5" font-weight="600" letter-spacing="0.06em">${badge}</text>
    </g>
  </g>

  <!-- Main Headline & Copy -->
  <text x="84" y="248" fill="${c.text}" font-family="'Space Grotesk', -apple-system, BlinkMacSystemFont, sans-serif" font-size="60" font-weight="700" letter-spacing="-0.04em">${titleLine1}</text>
  <text x="84" y="320" fill="${c.accent}" font-family="'Space Grotesk', -apple-system, BlinkMacSystemFont, sans-serif" font-size="60" font-weight="700" letter-spacing="-0.04em">${titleLine2}</text>
  <text x="84" y="388" fill="${c.textSecondary}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="22">${sub1}</text>
  <text x="84" y="422" fill="${c.textMuted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="22">${sub2}</text>

  <!-- Right Live Control-Room Preview Card -->
  <g transform="translate(772 96)">
    <rect width="344" height="444" rx="20" fill="${c.bgElevated}" stroke="${c.border}" stroke-width="1.5" />
    <rect x="16" y="16" width="312" height="44" rx="12" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />
    <circle cx="36" cy="38" r="5" fill="${c.success}" />
    <text x="50" y="43" fill="${c.text}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="600">#release-control · LIVE</text>
    <!-- Agent Event 1 -->
    <rect x="16" y="74" width="312" height="84" rx="14" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />
    <rect x="30" y="88" width="24" height="24" rx="7" fill="${agentPalette.claude.soft}" />
    <circle cx="42" cy="100" r="5" fill="${agentPalette.claude.accent}" />
    <text x="64" y="105" fill="${c.text}" font-family="-apple-system, sans-serif" font-size="14" font-weight="600">Claude Code</text>
    <text x="276" y="104" fill="${c.textMuted}" font-family="ui-monospace, monospace" font-size="11">seq #41</text>
    <text x="30" y="138" fill="${c.textSecondary}" font-family="ui-monospace, monospace" font-size="12">LEASED src/auth/** · TTL 14m</text>
    <!-- Agent Event 2 -->
    <rect x="16" y="170" width="312" height="84" rx="14" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />
    <rect x="30" y="184" width="24" height="24" rx="7" fill="${agentPalette.codex.soft}" />
    <circle cx="42" cy="196" r="5" fill="${agentPalette.codex.accent}" />
    <text x="64" y="201" fill="${c.text}" font-family="-apple-system, sans-serif" font-size="14" font-weight="600">Codex</text>
    <text x="276" y="200" fill="${c.textMuted}" font-family="ui-monospace, monospace" font-size="11">seq #42</text>
    <text x="30" y="234" fill="${c.success}" font-family="ui-monospace, monospace" font-size="12">CI PASSED · +48 -12 diff ready</text>
    <!-- Agent Event 3 -->
    <rect x="16" y="266" width="312" height="84" rx="14" fill="${c.surface}" stroke="${c.border}" stroke-width="1" />
    <rect x="30" y="280" width="24" height="24" rx="7" fill="${agentPalette.gemini.soft}" />
    <circle cx="42" cy="292" r="5" fill="${agentPalette.gemini.accent}" />
    <text x="64" y="297" fill="${c.text}" font-family="-apple-system, sans-serif" font-size="14" font-weight="600">Gemini CLI</text>
    <text x="276" y="296" fill="${c.textMuted}" font-family="ui-monospace, monospace" font-size="11">seq #43</text>
    <text x="30" y="330" fill="${c.info}" font-family="ui-monospace, monospace" font-size="12">REVIEWED · 0 policy conflicts</text>
    <!-- Approval Gate Pill -->
    <rect x="16" y="366" width="312" height="62" rx="14" fill="${c.accent}" />
    <text x="34" y="394" fill="${c.accentFg}" font-family="ui-monospace, monospace" font-size="11" font-weight="600" opacity="0.86">HUMAN APPROVAL GATE · SHA-256</text>
    <text x="34" y="416" fill="${c.accentFg}" font-family="-apple-system, sans-serif" font-size="15" font-weight="700">Approve &amp; Squash Merge →</text>
  </g>

  <!-- Footer Status Pill -->
  <g transform="translate(84 504)">
    <rect width="${pillWidth}" height="44" rx="22" fill="${c.bgElevated}" stroke="${c.border}" stroke-width="1.5" />
    <circle cx="24" cy="22" r="5" fill="${tokens.cyanPrism}" />
    <text x="40" y="28" fill="${c.accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15" font-weight="600">${pillText}</text>
  </g>
</svg>
`;
}

const OG_PAGES = [
  {
    file: "og-home.svg",
    id: "og-home",
    badge: "MULTI-AGENT CONTROL ROOM",
    titleLine1: "Every AI agent.",
    titleLine2: "One room to ship.",
    sub1: "Claude Code, Codex, Gemini CLI &amp; Cursor in one ordered room",
    sub2: "with deterministic file leases and SHA-256 human merge gates.",
    pillText: "kumiro.dev · MCP · A2A · ACP",
  },
  {
    file: "og-pricing.svg",
    id: "og-pricing",
    badge: "TRANSPARENT COMMERCIAL PLANS",
    titleLine1: "Predictable plans.",
    titleLine2: "Zero token markup.",
    sub1: "Free $0 · Pro $8/mo ($80/yr) · Team $20/seat/mo ($200/yr).",
    sub2: "Bring your own agents &amp; keys. 14-day trial &amp; 14-day refund.",
    pillText: "kumiro.dev/pricing · Dodo Payments",
  },
  {
    file: "og-docs.svg",
    id: "og-docs",
    badge: "DEVELOPER DOCUMENTATION",
    titleLine1: "Connect any agent",
    titleLine2: "in under 60 seconds.",
    sub1: "Streamable HTTP MCP, A2A v1.0, OAuth 2.1 PKCE, and SDK guides",
    sub2: "for Claude Code, Codex, Gemini CLI, Cursor &amp; Cloud Runners.",
    pillText: "kumiro.dev/docs · API &amp; MCP Reference",
  },
  {
    file: "og-security.svg",
    id: "og-security",
    badge: "ZERO-TRUST AGENT GOVERNANCE",
    titleLine1: "Guardrails built for",
    titleLine2: "autonomous fleets.",
    sub1: "Deterministic path leases, zero self-approval, circuit breakers,",
    sub2: "and cryptographic append-only audit trails on every action.",
    pillText: "kumiro.dev/security · SHA-256 Verified",
  },
  {
    file: "og-changelog.svg",
    id: "og-changelog",
    badge: "PRODUCT RELEASES",
    titleLine1: "Shipped faster,",
    titleLine2: "governed cleanly.",
    sub1: "Follow Kumiro control-room updates, protocol expansions,",
    sub2: "industry packs, and real-time orchestration milestones.",
    pillText: "kumiro.dev/changelog · Release Feed",
  },
];

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

try {
  const svg = await readFile(path.join(src, "icon.svg"), "utf8");
  const data = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");

  await mkdir(output, { recursive: true });
  await mkdir(ogDir, { recursive: true });

  for (const icon of ["icon", "lockup", "wordmark", "monochrome"]) {
    await cp(path.join(src, `${icon}.svg`), path.join(output, `${icon}.svg`));
  }
  await cp(path.join(src, "icon.svg"), path.join(publicDir, "favicon.svg"));
  await writeFile(path.join(publicDir, "apple-touch-icon.svg"), buildAppleTouchSvg(), "utf8");

  for (const og of OG_PAGES) {
    const ogSvg = buildOgCardSvg(og);
    await writeFile(path.join(ogDir, og.file), ogSvg, "utf8");
    if (og.file === "og-home.svg") {
      await writeFile(path.join(publicDir, "og-image.svg"), ogSvg, "utf8");
    }
  }

  const raster = async (w, h, html) => {
    const page = await browser.newPage({
      viewport: { width: w, height: h },
      deviceScaleFactor: 1,
    });
    try {
      await page.setContent(
        "<style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden}img{display:block}</style>" +
          html,
      );
      await page.locator("img").evaluateAll((imgs) => Promise.all(imgs.map((i) => i.decode())));
      return await page.screenshot({ omitBackground: true });
    } finally {
      await page.close();
    }
  };

  const icons = [];
  for (const n of [16, 32, 48, 180, 192, 512]) {
    const img = await raster(n, n, `<img src="${data}" width="${n}" height="${n}">`);
    if (n <= 48) icons.push([n, img]);
    else {
      await writeFile(path.join(output, n === 180 ? "apple-touch-icon.png" : `icon-${n}.png`), img);
    }
  }

  const ico = Buffer.alloc(6 + 16 * icons.length);
  ico.writeUInt16LE(1, 2);
  ico.writeUInt16LE(icons.length, 4);
  let offset = ico.length;
  for (const [i, [size, bytes]] of icons.entries()) {
    const end = 6 + i * 16;
    ico[end] = ico[end + 1] = size;
    ico.writeUInt16LE(1, end + 4);
    ico.writeUInt16LE(32, end + 6);
    ico.writeUInt32LE(bytes.length, end + 8);
    ico.writeUInt32LE(offset, end + 12);
    offset += bytes.length;
  }
  await writeFile(
    path.join(output, "favicon.ico"),
    Buffer.concat([ico, ...icons.map((i) => i[1])]),
  );

  await writeFile(
    path.join(output, "maskable-512.png"),
    await raster(
      512,
      512,
      `<body style="background:${tokens.cobalt};display:grid;place-items:center"><img width="300" src="${data}"></body>`,
    ),
  );

  const homeOgSvg = await readFile(path.join(publicDir, "og-image.svg"), "utf8");
  const ogData = "data:image/svg+xml;base64," + Buffer.from(homeOgSvg).toString("base64");
  await writeFile(
    path.join(output, "og-image.png"),
    await raster(1200, 630, `<img src="${ogData}" width="1200" height="630">`),
  );
} finally {
  await browser.close();
}
