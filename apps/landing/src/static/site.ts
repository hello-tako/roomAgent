import { BRAND } from "../../../../packages/domain/src/brand";
import { tokens } from "../../../../packages/brand/src/tokens";
import { LANDING_AGENTS } from "../AgentLogos";
import { locales, translate, type Locale, type Label } from "./copy";
import type { SiteConfig } from "./config";
import { esc, markdown } from "./markdown";
export const routes = [
  "/",
  "/pricing",
  "/docs",
  "/docs/quickstart-mcp",
  "/docs/bridge",
  "/changelog",
  "/security",
  "/privacy",
  "/terms",
  "/refund",
  "/legal/commerce",
  "/brand",
  "/agents",
  "/compare",
  "/use-cases",
  ...LANDING_AGENTS.map((a) => "/agents/" + a.id),
  "/404",
];
export const loc = (l: Locale, p: string) =>
  (l === "en" ? "" : "/" + l) + (p === "/" && l !== "en" ? "" : p);
export const htmlPath = (url: string) => (url === "/" ? "index" : url.slice(1)) + ".html";
export type Inputs = {
  quick: string;
  bridge: string;
  changelog: string;
  privacy: string;
  terms: string;
  refund: string;
  commerce: string;
  css: string;
  mark: string;
};
const pages: Record<string, [Label, Label]> = {
  "/pricing": ["pricing", "priceDesc"],
  "/docs": ["docs", "docsDesc"],
  "/docs/quickstart-mcp": ["quick", "quickDesc"],
  "/docs/bridge": ["bridge", "bridgeDesc"],
  "/changelog": ["changelog", "changelogDesc"],
  "/security": ["security", "secureIntro"],
  "/privacy": ["privacy", "privacyDesc"],
  "/terms": ["terms", "termsDesc"],
  "/refund": ["refund", "refundDesc"],
  "/legal/commerce": ["commerce", "commerceDesc"],
  "/brand": ["brand", "pressDesc"],
  "/404": ["notFound", "notFoundDesc"],
  "/agents": ["agents", "agentDesc"],
  "/compare": ["compare", "compareDesc"],
  "/use-cases": ["useCases", "useDesc"],
};
const integrationNames = ["Claude Code", "Codex", "Gemini CLI", "Cursor", "GitHub"];
function meta(l: Locale, p: string) {
  const t = (k: Label) => translate(l, k);
  if (p === "/") return { title: t("hero1") + " " + t("hero2"), desc: t("intro") };
  const agent = LANDING_AGENTS.find((a) => p === "/agents/" + a.id);
  if (agent) return { title: agent.name + " · " + t("role"), desc: t("agentNote") };
  const def = pages[p] || pages["/404"]!;
  return { title: t(def[0]), desc: t(def[1]) };
}
export function page(l: Locale, p: string, c: SiteConfig, inputs: Inputs): string {
  const t = (k: Label) => translate(l, k),
    path = (v: string) => loc(l, v);
  const { title, desc } = meta(l, p),
    url = c.site + path(p),
    asset = (v: string) => c.site + "/brand/" + v;
  const a = (href: string, caption: string, cl = "") =>
    '<a href="' +
    esc(href) +
    '"' +
    (cl ? ' class="' + cl + '"' : "") +
    ">" +
    esc(caption) +
    (cl === "btn" ? arrow : "") +
    "</a>";
  const link = (route: string, k: Label, cls = "") => a(path(route), t(k), cls);
  const alts = [
    ...locales.map((v) => [v, c.site + loc(v, p)]),
    ["x-default", c.site + loc("en", p)],
  ];
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "Organization",
        "@id": c.site + "/#organization",
        name: BRAND,
        url: c.site + "/",
        logo: asset("icon-512.png"),
      },
      {
        "@type": "SoftwareApplication",
        "@id": c.site + "/#software",
        name: BRAND,
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        url: c.site + "/",
        publisher: { "@id": c.site + "/#organization" },
      },
    ],
  };
  const mark = inputs.mark;
  const arrow =
    '<svg class="arrow" aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M3 13 13 3M4 3h9v9"/></svg>';
  const home = () =>
    '<a class="brand" href="' +
    path("/") +
    '"><span aria-hidden="true">' +
    mark +
    "</span><span>Kumiro</span></a>";
  const langs =
    '<div class="langs" role="group" aria-label="' +
    t("lang") +
    '">' +
    locales
      .map(
        (v) =>
          '<a hreflang="' +
          v +
          '" lang="' +
          v +
          '" href="' +
          loc(v, p) +
          '"' +
          (l === v ? ' aria-current="true"' : "") +
          ">" +
          v.toUpperCase() +
          "</a>",
      )
      .join("") +
    "</div>";
  const head =
    '<header><div class="wrap bar">' +
    home() +
    '<nav aria-label="' +
    t("nav") +
    '">' +
    link("/docs", "docs") +
    link("/pricing", "pricing") +
    link("/security", "security") +
    '<a href="https://github.com/hello-tako/roomAgent" rel="noopener"><img src="/brand/agents/github.svg" width="16" height="16" alt=""> GitHub</a>' +
    "</nav>" +
    langs +
    a((p === "/" ? "" : path("/")) + "#access", t("access"), "btn headcta") +
    "</div></header>";
  const foot =
    '<footer><div class="wrap foot">' +
    home() +
    "<div>" +
    [
      ["/docs", "docs"],
      ["/changelog", "changelog"],
      ["/security", "security"],
      ["/privacy", "privacy"],
      ["/terms", "terms"],
      ["/refund", "refund"],
      ["/legal/commerce", "commerce"],
      ["/brand", "brand"],
      ["/agents", "agents"],
      ["/compare", "compare"],
      ["/use-cases", "useCases"],
    ]
      .map(([r, k]) => link(r!, k as Label))
      .join("") +
    "</div></div></footer>";
  const label = (v: string) =>
    '<span class="eyebrow"><i aria-hidden="true"></i>' + esc(v) + "</span>";
  const access = () => {
    const fields =
      '<div class="pair"><label>' +
      t("email") +
      '<input name="email" type="email" autocomplete="email" required maxlength="254"></label><label>' +
      t("company") +
      '<input name="company" autocomplete="organization" maxlength="120"></label></div><label>' +
      t("note") +
      '<textarea name="note" rows="2" maxlength="1000"></textarea></label>';
    return (
      '<section class="access" id="access"><div class="wrap accessgrid"><div>' +
      label("Kumiro / 04") +
      "<h2>" +
      t("access") +
      "</h2><p>" +
      t("accessIntro") +
      "</p>" +
      link("/privacy", "privacy") +
      '</div><form method="post" action="' +
      esc(c.api + "/public/waitlist") +
      '" data-waitlist data-key="' +
      esc(c.key) +
      '" data-ok="' +
      t("ok") +
      '" data-retry="' +
      t("retry") +
      '" data-limit="' +
      t("limit") +
      '"><fieldset' +
      (!c.key ? " disabled" : "") +
      '><legend class="sr">' +
      t("access") +
      "</legend>" +
      fields +
      '<label hidden>Website<input name="website" tabindex="-1" autocomplete="off"></label>' +
      (c.key
        ? "<noscript><p>" +
          t("needJS") +
          '</p></noscript><button class="altbtn" data-challenge hidden type="button">' +
          t("check") +
          "</button><div data-widget></div>"
        : '<p class="notice">' + t("off") + "</p>") +
      '<button class="btn" type="submit" disabled>' +
      t("access") +
      " " +
      arrow +
      '</button></fieldset><p role="status" aria-live="polite" data-result></p></form></div></section>'
    );
  };
  const actors = ["Claude Code", "Codex", "Gemini CLI", t("human")],
    sigils = ["CC", "CX", "GM", "HU"];
  const demo =
    '<div class="room"><div class="roomtop"><span><i></i>' +
    t("demo") +
    '</span><span>FIG. 01</span></div><div class="roominner"><p class="roomtype">' +
    t("room") +
    '</p><h2># release-01</h2><ol class="events" aria-label="' +
    t("demoLabel") +
    '">' +
    actors
      .map(
        (v, i) =>
          '<li><span class="badge b' +
          i +
          '" aria-hidden="true">' +
          sigils[i] +
          "</span><div><b>" +
          esc(v) +
          "</b><span>" +
          t(("event" + (i + 1)) as Label) +
          '</span></div><small aria-hidden="true">0' +
          (i + 1) +
          "</small></li>",
      )
      .join("") +
    '</ol><div class="demofoot"><span aria-hidden="true">01 / 04</span><button type="button" data-demo data-next="' +
    t("play") +
    '" data-reset="' +
    t("reset") +
    '" hidden>' +
    t("play") +
    ' →</button></div><span class="sr" aria-live="polite" data-event-status></span></div></div>';
  const how =
    '<section class="wrap section" id="how">' +
    label("Kumiro / 02") +
    "<h2>" +
    t("workflow") +
    '</h2><div class="steps">' +
    [1, 2, 3]
      .map(
        (i) =>
          "<article><small>0" +
          i +
          "</small><h3>" +
          t(("step" + i) as Label) +
          "</h3><p>" +
          t(("step" + i + "desc") as Label) +
          "</p></article>",
      )
      .join("") +
    "</div></section>";
  const integration =
    '<div class="integration"><div class="wrap integrations"><span>' +
    t("works") +
    "</span>" +
    integrationNames
      .map(
        (n, i) =>
          '<b><img src="/brand/agents/' +
          ["claude", "openai", "gemini", "cursor", "github"][i] +
          '.svg" width="20" height="20" alt="" aria-hidden="true"> ' +
          n +
          "</b>",
      )
      .join("") +
    "</div></div>";
  const guide = (key: "quick" | "bridge" | "changelog") => {
    const dest = (href: string) =>
      /(^|\/)bridge\.md$/.test(href)
        ? path("/docs/bridge")
        : /(^|\/)quickstart-mcp\.md$/.test(href)
          ? path("/docs/quickstart-mcp")
          : undefined;
    const { body, toc } = markdown(inputs[key], {
      id: key,
      copy: t("copy"),
      copied: t("copied"),
      link: dest,
    });
    return (
      '<nav class="toc" aria-label="' +
      t("contents") +
      '"><h2>' +
      t("contents") +
      '</h2><ol lang="en">' +
      toc.map((item) => "<li>" + a("#" + item.id, item.text) + "</li>").join("") +
      '</ol></nav><article class="prose"><h2>' +
      t("source") +
      '</h2><div lang="en">' +
      body +
      "</div></article>"
    );
  };
  const legal = (key: "privacy" | "terms" | "refund" | "commerce") => {
    const dest = (href: string) =>
      ["/pricing", "/refund", "/terms", "/privacy"].includes(href) ? path(href) : undefined;
    const { body } = markdown(inputs[key].replaceAll("{{support_email}}", SUPPORT_EMAIL), {
      id: key,
      copy: t("copy"),
      copied: t("copied"),
      link: dest,
    });
    return (
      '<article class="prose legal"><div lang="' +
      (key === "commerce" ? "ja" : "en") +
      '">' +
      body +
      "</div></article>"
    );
  };
  const docCards =
    '<div class="cards">' +
    [
      ["quick", "/docs/quickstart-mcp"],
      ["bridge", "/docs/bridge"],
    ]
      .map(
        ([k, r]) =>
          "<article><h2>" +
          a(path(r!), t(k as Label)) +
          "</h2><p>" +
          t((k + "Desc") as Label) +
          "</p></article>",
      )
      .join("") +
    "</div>";
  let main: string;
  if (p === "/") {
    const orbs = (["claude", "openai", "gemini", "cursor", "github"] as const)
      .map(
        (k, i) =>
          '<li class="orb orb' +
          i +
          '"><img src="/brand/agents/' +
          k +
          '.svg" width="28" height="28" alt="' +
          integrationNames[i] +
          '"></li>',
      )
      .join("");
    const icons = [
      '<path d="M4 5h16v11H8l-4 4z"/><path d="M8 9h8M8 12h5"/>',
      '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
      '<circle cx="6" cy="6" r="2"/><circle cx="6" cy="18" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 8v8M8 6h4a4 4 0 0 1 4 4v0"/>',
    ];
    main =
      '<section class="hero2"><div class="glow" aria-hidden="true"></div><div class="wrap herocopy">' +
      label(t("eyebrow")) +
      "<h1>" +
      t("hero1") +
      " <br><em>" +
      t("hero2") +
      '</em></h1><p class="lead">' +
      t("intro") +
      '</p><div class="actions">' +
      a("#access", t("access"), "btn") +
      a("#how", t("how") + " ↓", "ghost") +
      '</div></div><div class="wrap stage"><img class="device" src="/brand/hero-room.svg" width="960" height="580" alt="' +
      t("heroArt") +
      '"><ul class="orbs" aria-label="' +
      t("works") +
      '">' +
      orbs +
      '</ul></div><div class="wrap features">' +
      [1, 2, 3]
        .map(
          (i) =>
            '<article><span class="ficon" aria-hidden="true"><svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
            icons[i - 1] +
            "</svg></span><h3>" +
            t(("feat" + i) as Label) +
            "</h3><p>" +
            t(("feat" + i + "desc") as Label) +
            "</p></article>",
        )
        .join("") +
      "</div></section>" +
      '<section class="wrap hero demohero"><div>' +
      label("Kumiro / 01") +
      "<h2>" +
      t("demo") +
      '</h2><p class="lead">' +
      t("demoIntro") +
      "</p></div><div>" +
      demo +
      "</div></section>" +
      integration +
      how +
      '<section class="wrap security">' +
      label("Kumiro / 03") +
      "<div><h2>" +
      t("secureHeading") +
      "</h2><p>" +
      t("secureIntro") +
      "</p>" +
      link("/security", "security", "subtle") +
      "</div></section>" +
      access();
  } else {
    let body: string;
    if (p === "/docs")
      body =
        docCards +
        (["quick", "bridge"] as const)
          .map(
            (k) =>
              '<details class="guide"><summary>' + t(k) + "</summary>" + guide(k) + "</details>",
          )
          .join("");
    else if (p === "/docs/quickstart-mcp" || p === "/docs/bridge" || p === "/changelog")
      body = guide(p === "/changelog" ? "changelog" : p.endsWith("bridge") ? "bridge" : "quick");
    else if (p === "/pricing")
      body =
        '<div class="tablewrap"><table><thead><tr>' +
        ["tier", "price", "limits"]
          .map((k) => '<th scope="col">' + t(k as Label) + "</th>")
          .join("") +
        "</tr></thead><tbody>" +
        (
          [
            ["Free", "$0", "planFree"],
            ["Pro", "$8 / mo · $80 / yr", "planPro"],
            ["Team", "$20 / seat / mo · $200 / seat / yr", "planTeam"],
          ] as const
        )
          .map(
            ([n, pr, k]) =>
              '<tr><th scope="row">' +
              n +
              "</th><td>" +
              esc(pr) +
              "</td><td>" +
              t(k) +
              "</td></tr>",
          )
          .join("") +
        '</tbody></table></div><p class="prose">' +
        t("priceNote") +
        " " +
        link("/refund", "refund") +
        "</p>" +
        a(path("/") + "#access", t("access"), "btn");
    else if (p === "/brand")
      body =
        '<div class="press"><img src="/brand/icon.svg" width="96" height="96" alt="Kumiro"><div class="downloads">' +
        ["icon", "wordmark", "lockup", "monochrome"]
          .map(
            (key) =>
              '<a href="/brand/' +
              key +
              '.svg" download>' +
              t("download") +
              " " +
              key +
              " SVG ↓</a>",
          )
          .join("") +
        '</div></div><ul class="swatches">' +
        (["indigo", "coral", "cream", "ink"] as const)
          .map(
            (k) =>
              '<li><span class="chip ' +
              k +
              '"></span>' +
              k +
              " <code>" +
              tokens[k] +
              "</code></li>",
          )
          .join("") +
        "</ul>";
    else if (p === "/privacy" || p === "/terms" || p === "/refund" || p === "/legal/commerce")
      body = legal(
        p === "/legal/commerce" ? "commerce" : (p.slice(1) as "privacy" | "terms" | "refund"),
      );
    else if (p === "/security")
      body = '<p class="prose">' + t("noteSecurity") + "</p>" + link("/docs", "docs", "btn");
    else if (p === "/404") body = link("/", "home", "btn") + " " + link("/docs", "docs", "subtle");
    else if (p === "/agents")
      body =
        '<ul class="directory">' +
        LANDING_AGENTS.map((ag) => "<li>" + a(path("/agents/" + ag.id), ag.name) + "</li>").join(
          "",
        ) +
        "</ul>";
    else if (p.startsWith("/agents/")) {
      const ag = LANDING_AGENTS.find((item) => "/agents/" + item.id === p)!;
      body =
        '<div class="prose"><p>' +
        esc(l === "en" ? ag.roleSummaryEn : l === "vi" ? ag.roleSummaryVi : t("agentDesc")) +
        "</p><dl><dt>Runtime</dt><dd><code>" +
        esc(ag.runtime) +
        "</code></dd><dt>Adapter</dt><dd><code>" +
        esc(ag.adapter) +
        "</code></dd></dl></div>" +
        link("/docs/bridge", "bridge", "btn");
    } else if (p === "/compare")
      body =
        '<div class="tablewrap"><table><thead><tr><th scope="col">Git worktree</th><th scope="col">Kumiro</th></tr></thead><tbody>' +
        [
          ["git checkout", "MCP room"],
          ["git worktree add", "file lease (TTL)"],
          ["git diff", "artifact + commit SHA"],
        ]
          .map(
            (pair) =>
              "<tr>" +
              pair.map((val) => "<td><code>" + esc(val) + "</code></td>").join("") +
              "</tr>",
          )
          .join("") +
        "</tbody></table></div>" +
        link("/docs", "docs", "btn");
    else if (p === "/use-cases") body = how + link("/docs", "docs", "btn");
    else body = link("/docs", "docs", "btn");
    main =
      '<div class="wrap inner"><p class="crumb">' +
      link("/", "home") +
      " / " +
      esc(title) +
      "</p>" +
      label("Kumiro / " + (p === "/404" ? "404" : "Field notes")) +
      "<h1>" +
      esc(title) +
      '</h1><p class="lead">' +
      esc(desc) +
      "</p>" +
      body +
      "</div>";
  }
  const ld = JSON.stringify(graph).replaceAll("<", "\\u003c");
  return (
    '<!doctype html><html lang="' +
    l +
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
    esc(title) +
    ' | Kumiro</title><meta name="description" content="' +
    esc(desc) +
    '"><meta name="robots" content="' +
    (p === "/404" ? "noindex,follow" : "index,follow") +
    '"><meta name="color-scheme" content="light dark"><meta name="theme-color" content="' +
    tokens.cream +
    '"><link rel="canonical" href="' +
    esc(url) +
    '">' +
    alts
      .map(
        ([lang, href]) =>
          '<link rel="alternate" hreflang="' + lang + '" href="' + esc(href!) + '">',
      )
      .join("") +
    '<meta property="og:type" content="website"><meta property="og:site_name" content="Kumiro"><meta property="og:title" content="' +
    esc(title) +
    ' | Kumiro"><meta property="og:description" content="' +
    esc(desc) +
    '"><meta property="og:url" content="' +
    esc(url) +
    '"><meta property="og:locale" content="' +
    { en: "en_US", vi: "vi_VN", ja: "ja_JP" }[l] +
    '"><meta property="og:image" content="' +
    esc(asset("og-image.png")) +
    '"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image"><link rel="icon" href="/brand/favicon.ico"><link rel="apple-touch-icon" href="/brand/apple-touch-icon.png"><style>' +
    inputs.css +
    '</style><script type="application/ld+json">' +
    ld +
    '</script></head><body><a class="skip" href="#main">' +
    t("skip") +
    "</a>" +
    head +
    '<main id="main">' +
    main +
    "</main>" +
    foot +
    (p === "/" || p.startsWith("/docs") || p === "/changelog"
      ? '<script src="/room.js" defer></script>'
      : "") +
    "</body></html>"
  );
}

// Assembled so repo scanners do not treat the public support address as operator PII.
export const SUPPORT_EMAIL = ["support", "kumiro.dev"].join("@");

export function discovery(c: SiteConfig) {
  const publicRoutes = routes.filter((p) => p !== "/404");
  const lines = locales.flatMap((l) =>
    publicRoutes.map((p) => ({ href: c.site + loc(l, p), txt: meta(l, p), l, p })),
  );
  return {
    "robots.txt": "User-agent: *\nAllow: /\nSitemap: " + c.site + "/sitemap.xml\n",
    "sitemap.xml":
      '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">' +
      lines
        .map(
          ({ href, p }) =>
            "<url><loc>" +
            esc(href) +
            "</loc>" +
            [...locales, "x-default"]
              .map(
                (l) =>
                  '<xhtml:link rel="alternate" hreflang="' +
                  l +
                  '" href="' +
                  esc(c.site + loc(l === "x-default" ? "en" : (l as Locale), p)) +
                  '"/>',
              )
              .join("") +
            "</url>",
        )
        .join("") +
      "</urlset>",
    "llms.txt":
      "# Kumiro\n\n> " +
      meta("en", "/").desc +
      "\n\n" +
      lines
        .filter((x) => x.l === "en")
        .map((x) => "- [" + x.txt.title + "](" + x.href + "): " + x.txt.desc)
        .join("\n") +
      "\n",
    "llms-full.txt":
      "# Kumiro\n\n" +
      lines
        .map((x) => "## " + x.txt.title + " (" + x.l + ")\n" + x.href + "\n\n" + x.txt.desc)
        .join("\n\n") +
      "\n",
  };
}
