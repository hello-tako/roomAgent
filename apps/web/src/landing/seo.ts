import { useEffect } from "react";
import { BRAND_URLS, isW6PersonaLandingEnabled } from "../shared/constants";
const OG_LOCALE: Record<"en" | "vi" | "ja", string> = {
  en: "en_US",
  vi: "vi_VN",
  ja: "ja_JP",
};
const H: [string, string, string] = [
  "Kumiro",
  "MCP workspace for AI agents with file leases.",
  "home",
];
const R: Record<string, [string, string, string]> = {
  "/": H,
  "/pricing": [
    "Pricing · Kumiro",
    "Free, Pro $8/mo ($80/yr), Team $20/seat/mo ($200/seat/yr), 14-day trial.",
    "pricing",
  ],
  "/docs": ["Docs · Kumiro", "Quickstarts, REST v1, SDKs, Domain Packs & governance.", "docs"],
  "/security": ["Security · Kumiro", "Hash-chain audit, file leases, 2FA/TOTP & RBAC.", "security"],
  "/changelog": ["Changelog · Kumiro", "Product releases and reliability updates.", "changelog"],
  "/status": ["Status · Kumiro", "Live component checks and public incidents.", "home"],
  "/support": ["Support · Kumiro", "Support channels, documentation, and billing help.", "home"],
  "/privacy": [
    "Privacy · Kumiro",
    "Kumiro privacy policy and data lifecycle practices.",
    "security",
  ],
  "/terms": ["Terms · Kumiro", "Kumiro terms of service.", "security"],
  "/refund": ["Refund Policy · Kumiro", "14-day money-back guarantee on first payment.", "pricing"],
  "/legal/commerce": [
    "Commerce Disclosure · Kumiro",
    "Specified commercial transactions disclosure.",
    "home",
  ],
  "/replay": [
    "Room Replay · Kumiro",
    "DLP-scrubbed SHA-256 verified multi-agent room replay and 1-click pack fork.",
    "home",
  ],
};
export function useLandingSeo({
  pathname,
  lang = "en",
}: {
  pathname: string;
  lang?: "en" | "vi" | "ja";
}) {
  useEffect(() => {
    const h = typeof document < "u" ? document.head : null;
    if (!h) return;
    const rawP = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
    if (rawP.startsWith("/for/") && isW6PersonaLandingEnabled()) return;
    const p = rawP.startsWith("/docs/") ? "/docs" : rawP.startsWith("/replay/") ? "/replay" : rawP,
      [t, d, og] = R[p] ?? H;
    const o = (typeof window < "u" && window.location?.origin) || BRAND_URLS.SITE_URL,
      u = o + rawP,
      img = `${o}/og/og-${og}.svg`;
    const put = (s: string, tag: string, a: Record<string, string>, x?: string) => {
      let e = h.querySelector?.(s) as HTMLElement | null;
      if (!e) {
        e = document.createElement(tag);
        h.appendChild(e);
      }
      for (const [k, v] of Object.entries(a)) e.setAttribute(k, v);
      if (x !== undefined) e.textContent = x;
    };
    const m = (a: string, k: string, v: string) =>
      put(`meta[${a}="${k}"]`, "meta", { [a]: k, content: v });
    document.title = t;
    m("name", "description", d);
    m("name", "twitter:card", "summary_large_image");
    for (const [k, v] of [
      ["title", t],
      ["description", d],
      ["image", img],
    ] as const) {
      m("property", `og:${k}`, v);
      m("name", `twitter:${k}`, v);
    }
    for (const [k, v] of [
      ["type", "website"],
      ["site_name", "Kumiro"],
      ["locale", OG_LOCALE[lang] ?? "en_US"],
      ["url", u],
    ] as const)
      m("property", `og:${k}`, v);
    put('link[rel="canonical"]', "link", { rel: "canonical", href: u });
    for (const l of ["en", "vi", "ja", "x-default"])
      put(`link[rel="alternate"][hreflang="${l}"]`, "link", {
        rel: "alternate",
        hreflang: l,
        href: u,
      });
    const g: unknown[] = [
      {
        "@type": "SoftwareApplication",
        name: "Kumiro",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        url: o,
        offers: ["0", "8", "20"].map((v) => ({ "@type": "Offer", price: v, priceCurrency: "USD" })),
      },
    ];
    if (p === "/docs")
      g.push(
        { "@type": "TechArticle", headline: t, url: u, inLanguage: lang },
        {
          "@type": "FAQPage",
          mainEntity: [
            {
              "@type": "Question",
              name: "Pricing",
              acceptedAnswer: {
                "@type": "Answer",
                text: "Free, Pro $8/mo ($80/yr), Team $20/seat/mo ($200/seat/yr), 14-day trial & refund via Dodo Payments.",
              },
            },
          ],
        },
      );
    put(
      'script[type="application/ld+json"]',
      "script",
      { type: "application/ld+json", "data-kumiro-seo": "1" },
      JSON.stringify({ "@context": "https://schema.org", "@graph": g }).replace(/</g, "\\u003c"),
    );
  }, [pathname, lang]);
}
