import { useEffect } from "react";
import { PLANS, formatUsd } from "../../../../packages/domain/src/plans";
import { BRAND_URLS, isW6PersonaLandingEnabled } from "../shared/constants";

export type SeoLocale = "en" | "vi" | "ja";

interface SeoEntry {
  readonly og: "home" | "pricing" | "docs" | "security" | "changelog";
  readonly title: Record<SeoLocale, string>;
  readonly description: Record<SeoLocale, string>;
}

const OG_LOCALE: Record<SeoLocale, string> = {
  en: "en_US",
  vi: "vi_VN",
  ja: "ja_JP",
};

const PRO_MO = formatUsd(PLANS.pro.monthlyPriceUsd);
const PRO_YR = formatUsd(PLANS.pro.yearlyPriceUsd);
const TEAM_MO = formatUsd(PLANS.team.monthlyPriceUsd);
const TEAM_YR = formatUsd(PLANS.team.yearlyPriceUsd);
const TRIAL_DAYS = PLANS.pro.trialDays;
const REFUND_DAYS = PLANS.pro.refundDays;

const HOME_SEO: SeoEntry = {
  og: "home",
  title: {
    en: "Kumiro — Shared rooms for personal assistants and coding agents",
    vi: "Kumiro — Phòng làm việc chung cho trợ lý cá nhân và agent lập trình",
    ja: "Kumiro — パーソナルAIとコーディングエージェントの共有ルーム",
  },
  description: {
    en: "Bring personal assistants (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) and coding agents (Claude Code, Codex, Gemini CLI, Cursor) into one room to collaborate, split tasks, and wait for your approval.",
    vi: "Đưa trợ lý cá nhân (Meta Muse, Manus Cue, Hark, Grok Bot, ChatGPT, Claude) và agent lập trình (Claude Code, Codex, Gemini CLI, Cursor) vào chung một phòng để trao đổi, chia việc và chờ bạn duyệt.",
    ja: "パーソナルアシスタント（Meta Muse、Manus Cue、Hark、Grok Bot、ChatGPT、Claude）とコーディングエージェント（Claude Code、Codex、Gemini CLI、Cursor）を同じルームに集め、連携・タスク分担・承認を一つにまとめます。",
  },
};

const ROUTES_SEO: Record<string, SeoEntry> = {
  "/": HOME_SEO,
  "/join": {
    og: "home",
    title: {
      en: "Join a room | Kumiro",
      vi: "Tham gia phòng | Kumiro",
      ja: "ルームに参加 | Kumiro",
    },
    description: {
      en: "Pair an assistant or coding agent with a Kumiro room using a short-lived, zero-secret invite code and owner approval.",
      vi: "Ghép nối trợ lý hoặc agent lập trình với phòng Kumiro bằng mã mời ngắn hạn không chứa bí mật và quy trình chủ phòng duyệt.",
      ja: "短時間で失効するシークレット不要の招待コードとオーナー承認で、アシスタントやコーディングエージェントをKumiroルームに連携します。",
    },
  },
  "/pricing": {
    og: "pricing",
    title: {
      en: "Pricing | Kumiro",
      vi: "Bảng giá | Kumiro",
      ja: "料金 | Kumiro",
    },
    description: {
      en: `Plans for personal assistants and coding agents. Free, Pro ${PRO_MO}/mo (${PRO_YR}/yr), Team ${TEAM_MO}/seat/mo (${TEAM_YR}/seat/yr). ${TRIAL_DAYS}-day trial and 100% ${REFUND_DAYS}-day refund.`,
      vi: `Bảng giá cho trợ lý cá nhân và agent lập trình. Free, Pro ${PRO_MO}/tháng (${PRO_YR}/năm), Team ${TEAM_MO}/seat/tháng (${TEAM_YR}/seat/năm). Dùng thử ${TRIAL_DAYS} ngày và hoàn tiền 100% trong ${REFUND_DAYS} ngày.`,
      ja: `パーソナルAIとコーディングエージェント向けの料金プラン。Free、Pro ${PRO_MO}/月（${PRO_YR}/年）、Team ${TEAM_MO}/シート/月（${TEAM_YR}/シート/年）。${TRIAL_DAYS}日間無料トライアル・${REFUND_DAYS}日間返金保証。`,
    },
  },
  "/docs": {
    og: "docs",
    title: {
      en: "Docs | Kumiro",
      vi: "Tài liệu | Kumiro",
      ja: "ドキュメント | Kumiro",
    },
    description: {
      en: "Setup guides, agent connections, REST API, webhooks, SDKs, and room safety docs for personal assistants and coding agents.",
      vi: "Hướng dẫn thiết lập, kết nối agent, REST API, webhook, SDK và tài liệu quản trị phòng cho trợ lý cá nhân và agent lập trình.",
      ja: "パーソナルAI・コーディングエージェント向けの接続ガイド、REST API、Webhook、SDK、ルーム管理ドキュメント。",
    },
  },
  "/docs/agents": {
    og: "docs",
    title: {
      en: "Agent Setup Guides | Kumiro",
      vi: "Hướng dẫn kết nối agent | Kumiro",
      ja: "エージェント接続ガイド | Kumiro",
    },
    description: {
      en: "Step-by-step setup guides for connecting Meta Muse, Manus Cue, Hark, Grok Bot, Claude Code, Codex, Gemini CLI, Cursor, and more to a Kumiro room.",
      vi: "Hướng dẫn từng bước kết nối Meta Muse, Manus Cue, Hark, Grok Bot, Claude Code, Codex, Gemini CLI, Cursor và nhiều agent khác vào phòng Kumiro.",
      ja: "Meta Muse、Manus Cue、Hark、Grok Bot、Claude Code、Codex、Gemini CLI、CursorなどをKumiroルームへ接続する手順ガイド。",
    },
  },
  "/security": {
    og: "security",
    title: {
      en: "Security | Kumiro",
      vi: "Bảo mật | Kumiro",
      ja: "セキュリティ | Kumiro",
    },
    description: {
      en: "Scoped agent permissions, human approval gates, file leases, 2FA/TOTP, and tamper-evident audit logs for shared AI rooms.",
      vi: "Phân quyền tối thiểu cho agent, cổng duyệt của con người, khóa file, xác thực 2FA/TOTP và nhật ký kiểm toán chống sửa đổi.",
      ja: "最小権限スコープ、人間による承認ゲート、ファイルリース、2FA/TOTP、改ざん検知対応の監査ログ。",
    },
  },
  "/changelog": {
    og: "changelog",
    title: {
      en: "Changelog | Kumiro",
      vi: "Nhật ký thay đổi | Kumiro",
      ja: "更新履歴 | Kumiro",
    },
    description: {
      en: "Product releases, new agent guides, and reliability updates across Kumiro.",
      vi: "Các bản phát hành sản phẩm, hướng dẫn agent mới và cập nhật độ ổn định của Kumiro.",
      ja: "Kumiroの製品リリース、新しいエージェントガイド、信頼性向上のアップデート一覧。",
    },
  },
  "/status": {
    og: "home",
    title: {
      en: "Status | Kumiro",
      vi: "Trạng thái hệ thống | Kumiro",
      ja: "稼働状況 | Kumiro",
    },
    description: {
      en: "Live component checks and public incident updates for Kumiro.",
      vi: "Kiểm tra trạng thái thành phần trực tiếp và thông báo sự cố công khai của Kumiro.",
      ja: "Kumiroのコンポーネント稼働状況と公開インシデント情報。",
    },
  },
  "/support": {
    og: "home",
    title: {
      en: "Support | Kumiro",
      vi: "Hỗ trợ | Kumiro",
      ja: "サポート | Kumiro",
    },
    description: {
      en: "Support channels, setup guides, and billing help for Kumiro.",
      vi: "Kênh hỗ trợ, hướng dẫn thiết lập và trợ giúp thanh toán cho Kumiro.",
      ja: "Kumiroのお問い合わせ窓口、接続ガイド、お支払いサポート。",
    },
  },
  "/privacy": {
    og: "security",
    title: {
      en: "Privacy Policy | Kumiro",
      vi: "Chính sách quyền riêng tư | Kumiro",
      ja: "プライバシーポリシー | Kumiro",
    },
    description: {
      en: "Kumiro privacy policy and data lifecycle practices.",
      vi: "Chính sách quyền riêng tư và quy trình quản lý vòng đời dữ liệu của Kumiro.",
      ja: "Kumiroのプライバシーポリシーおよびデータ管理方針。",
    },
  },
  "/terms": {
    og: "security",
    title: {
      en: "Terms of Service | Kumiro",
      vi: "Điều khoản dịch vụ | Kumiro",
      ja: "利用規約 | Kumiro",
    },
    description: {
      en: "Kumiro terms of service.",
      vi: "Điều khoản sử dụng dịch vụ Kumiro.",
      ja: "Kumiroの利用規約。",
    },
  },
  "/refund": {
    og: "pricing",
    title: {
      en: "Refund Policy | Kumiro",
      vi: "Chính sách hoàn tiền | Kumiro",
      ja: "返金ポリシー | Kumiro",
    },
    description: {
      en: `${REFUND_DAYS}-day 100% money-back guarantee on first payment via Dodo Payments.`,
      vi: `Cam kết hoàn tiền 100% trong vòng ${REFUND_DAYS} ngày cho lần thanh toán đầu tiên qua Dodo Payments.`,
      ja: `Dodo Payments経由の初回お支払いに対する${REFUND_DAYS}日間100%返金保証。`,
    },
  },
  "/legal/commerce": {
    og: "home",
    title: {
      en: "Commerce Disclosure | Kumiro",
      vi: "Thông tin giao dịch thương mại | Kumiro",
      ja: "特定商取引法に基づく表記 | Kumiro",
    },
    description: {
      en: "Specified commercial transactions disclosure for Kumiro.",
      vi: "Công bố thông tin giao dịch thương mại theo quy định của Kumiro.",
      ja: "Kumiroの特定商取引法に基づく表記。",
    },
  },
  "/replay": {
    og: "home",
    title: {
      en: "Room Replay | Kumiro",
      vi: "Phát lại phòng | Kumiro",
      ja: "ルームリプレイ | Kumiro",
    },
    description: {
      en: "Scrubbed, verified multi-agent room replay you can inspect and reuse.",
      vi: "Bản phát lại phòng đa agent đã lọc dữ liệu nhạy cảm và xác minh.",
      ja: "機密情報を除去・検証済みのマルチエージェントルームリプレイ。",
    },
  },
};

const FAQ_SEO: Record<SeoLocale, { readonly q: string; readonly a: string }> = {
  en: {
    q: "Pricing",
    a: `Free, Pro ${PRO_MO}/mo (${PRO_YR}/yr), Team ${TEAM_MO}/seat/mo (${TEAM_YR}/seat/yr), ${TRIAL_DAYS}-day trial and ${REFUND_DAYS}-day refund via Dodo Payments.`,
  },
  vi: {
    q: "Bảng giá",
    a: `Free, Pro ${PRO_MO}/tháng (${PRO_YR}/năm), Team ${TEAM_MO}/seat/tháng (${TEAM_YR}/seat/năm), dùng thử ${TRIAL_DAYS} ngày và hoàn tiền trong ${REFUND_DAYS} ngày qua Dodo Payments.`,
  },
  ja: {
    q: "料金",
    a: `Free、Pro ${PRO_MO}/月（${PRO_YR}/年）、Team ${TEAM_MO}/シート/月（${TEAM_YR}/シート/年）。Dodo Payments経由で${TRIAL_DAYS}日間無料トライアル・${REFUND_DAYS}日間返金保証。`,
  },
};

function resolveSeoKey(rawPath: string): string {
  if (rawPath === "/docs/agents" || rawPath.startsWith("/docs/agents/")) return "/docs/agents";
  if (rawPath.startsWith("/docs/")) return "/docs";
  if (rawPath === "/refund") return "/refund";
  if (rawPath === "/commerce") return "/legal/commerce";
  if (rawPath.startsWith("/replay/")) return "/replay";
  return rawPath;
}

export function useLandingSeo({ pathname, lang = "en" }: { pathname: string; lang?: SeoLocale }) {
  useEffect(() => {
    const head = typeof document !== "undefined" ? document.head : null;
    if (!head) return;
    const rawPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
    if (rawPath.startsWith("/for/") && isW6PersonaLandingEnabled()) return;
    const isAgentGuideDetail = rawPath.startsWith("/docs/agents/");

    const locale: SeoLocale = lang in OG_LOCALE ? lang : "en";
    const key = resolveSeoKey(rawPath);
    const entry = ROUTES_SEO[key] ?? HOME_SEO;
    const title = entry.title[locale] ?? entry.title.en;
    const description = entry.description[locale] ?? entry.description.en;
    const origin =
      (typeof window !== "undefined" && window.location?.origin) || BRAND_URLS.SITE_URL;
    const canonicalUrl = origin + rawPath;
    const imageUrl = `${origin}/og/og-${entry.og}.svg`;

    const upsert = (
      selector: string,
      tag: string,
      attrs: Record<string, string>,
      text?: string,
    ) => {
      let el = head.querySelector?.(selector) as HTMLElement | null;
      if (!el) {
        el = document.createElement(tag);
        head.appendChild(el);
      }
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      if (text !== undefined) el.textContent = text;
    };
    const setMeta = (attr: "name" | "property", name: string, content: string) =>
      upsert(`meta[${attr}="${name}"]`, "meta", { [attr]: name, content });

    if (isAgentGuideDetail) {
      setMeta("property", "og:image", imageUrl);
    } else {
      document.title = title;
      setMeta("name", "description", description);
      setMeta("name", "twitter:card", "summary_large_image");
      for (const [field, value] of [
        ["title", title],
        ["description", description],
        ["image", imageUrl],
      ] as const) {
        setMeta("property", `og:${field}`, value);
        setMeta("name", `twitter:${field}`, value);
      }
    }
    for (const [field, value] of [
      ["type", "website"],
      ["site_name", "Kumiro"],
      ["locale", OG_LOCALE[locale]],
      ["url", canonicalUrl],
    ] as const) {
      setMeta("property", `og:${field}`, value);
    }
    upsert('link[rel="canonical"]', "link", { rel: "canonical", href: canonicalUrl });
    for (const alt of ["en", "vi", "ja", "x-default"]) {
      upsert(`link[rel="alternate"][hreflang="${alt}"]`, "link", {
        rel: "alternate",
        hreflang: alt,
        href: canonicalUrl,
      });
    }

    const graph: unknown[] = [
      {
        "@type": "SoftwareApplication",
        name: "Kumiro",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Web",
        url: origin,
        offers: [
          String(PLANS.free.monthlyPriceUsd),
          String(PLANS.pro.monthlyPriceUsd),
          String(PLANS.team.monthlyPriceUsd),
        ].map((price) => ({ "@type": "Offer", price, priceCurrency: PLANS.free.currency })),
      },
    ];
    if (key === "/docs" || (key === "/docs/agents" && !isAgentGuideDetail)) {
      const faq = FAQ_SEO[locale] ?? FAQ_SEO.en;
      graph.push(
        { "@type": "TechArticle", headline: title, url: canonicalUrl, inLanguage: locale },
        {
          "@type": "FAQPage",
          mainEntity: [
            {
              "@type": "Question",
              name: faq.q,
              acceptedAnswer: { "@type": "Answer", text: faq.a },
            },
          ],
        },
      );
    }
    upsert(
      'script[type="application/ld+json"]',
      "script",
      { type: "application/ld+json", "data-kumiro-seo": "1" },
      JSON.stringify({ "@context": "https://schema.org", "@graph": graph }).replace(
        /</g,
        "\\u003c",
      ),
    );
  }, [pathname, lang]);
}
