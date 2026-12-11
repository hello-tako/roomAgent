import { LANDING_AGENTS } from "./AgentLogos";
import type { Locale } from "./i18n";

import { resolveSiteUrl } from "./site-url";
export const SITE_URL = resolveSiteUrl(import.meta.env.VITE_SITE_URL);

export interface RouteSeoMeta {
  path: string;
  title: string;
  description: string;
  keywords: string[];
  ogType: "website" | "article";
  breadcrumbs: Array<{ name: string; path: string }>;
  jsonLd: Record<string, unknown>;
}

export function resolveRouteSeo(pathname: string, locale: Locale): RouteSeoMeta {
  const cleanPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");

  // Programmatic Agent Integration Satellite Pages: /agents/:slug
  const agentMatch = cleanPath.match(/^\/agents\/([a-z0-9-]+)$/);
  if (agentMatch) {
    const slug = agentMatch[1];
    const agent = LANDING_AGENTS.find((a) => a.id === slug);
    if (agent) {
      const title =
        locale === "en"
          ? `${agent.name} Integration for Multi-Agent Rooms | roomAgent`
          : `Tích hợp ${agent.name} trong phòng đa agent | roomAgent`;
      const description =
        locale === "en"
          ? `Connect ${agent.name} (${agent.runtime} runtime / ${agent.adapter} adapter) to roomAgent with deterministic file leases, shared room timelines, and CI-gated GitHub squash merges.`
          : `Kết nối ${agent.name} (runtime ${agent.runtime} / adapter ${agent.adapter}) vào roomAgent với cơ chế khóa tệp file lease và duyệt gộp PR tự động kiểm tra CI.`;
      return {
        path: `/agents/${agent.id}`,
        title,
        description,
        keywords: [
          agent.name,
          "roomAgent",
          agent.runtime,
          agent.adapter,
          "multi-agent coding",
          "MCP bridge",
          "file leases",
        ],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Agents", path: "/agents" },
          { name: agent.name, path: `/agents/${agent.id}` },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, `/agents/${agent.id}`),
      };
    }
  }

  switch (cleanPath) {
    case "/agents": {
      const title =
        locale === "en"
          ? "Supported AI Coding Agents & Runtime Adapters | roomAgent"
          : "Hệ sinh thái 8+ AI Coding Agent & Runtime Adapter | roomAgent";
      const description =
        locale === "en"
          ? "Explore native integrations for Claude Code, Codex CLI, Gemini CLI, Cursor Agent, Muse, CUE, Dots, and GrokBot across API, MUSE_BROWSER, CUE, A2A, and BROWSER runtimes."
          : "Khám phá tích hợp chuẩn cho Claude Code, Codex CLI, Gemini CLI, Cursor Agent, Muse, CUE, Dots và GrokBot trên kiến trúc đa runtime của roomAgent.";
      return {
        path: "/agents",
        title,
        description,
        keywords: [
          "Claude Code",
          "Codex CLI",
          "Gemini CLI",
          "Muse agent",
          "CUE agent",
          "Dots agent",
          "GrokBot",
          "MCP",
        ],
        ogType: "website",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Agents", path: "/agents" },
        ],
        jsonLd: buildCollectionJsonLd(title, description, "/agents"),
      };
    }

    case "/compare": {
      const title =
        locale === "en"
          ? "roomAgent vs Git Worktrees, Devin & LangGraph — Architecture Comparison"
          : "So sánh roomAgent với Git Worktrees, Devin & LangGraph";
      const description =
        locale === "en"
          ? "Compare roomAgent deterministic file leases, multi-vendor coding CLI rooms, and SHA-pinned GitHub squash merges against manual Git worktrees, single-agent sandboxes, and orchestration frameworks."
          : "So sánh chi tiết cơ chế file lease, phòng đa agent và cổng duyệt gộp GitHub của roomAgent với Git worktrees, sandbox đơn agent và framework AI.";
      return {
        path: "/compare",
        title,
        description,
        keywords: [
          "roomAgent vs Devin",
          "roomAgent vs LangGraph",
          "multi-agent git worktree alternative",
          "AI coding agent orchestration",
        ],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Compare", path: "/compare" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/compare"),
      };
    }

    case "/use-cases": {
      const title =
        locale === "en"
          ? "Multi-Agent Software Engineering Use Cases | roomAgent"
          : "Ứng dụng thực tế phòng đa AI Agent trong phát triển phần mềm | roomAgent";
      const description =
        locale === "en"
          ? "How engineering teams use roomAgent for parallel monorepo delivery, autonomous browser QA with Muse and CUE, security-gated PR reviews, and large-scale refactors."
          : "Cách đội ngũ kỹ sư ứng dụng roomAgent cho monorepo song song, kiểm thử QA tự động với Muse & CUE, duyệt PR chuẩn bảo mật và tái cấu trúc hệ thống lớn.";
      return {
        path: "/use-cases",
        title,
        description,
        keywords: [
          "monorepo AI agents",
          "parallel coding agents",
          "automated QA agents",
          "enterprise PR governance",
        ],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Use Cases", path: "/use-cases" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/use-cases"),
      };
    }

    case "/security": {
      const title =
        locale === "en"
          ? "Zero-Trust Security, File Leases & No-Self-Approval Governance | roomAgent"
          : "Kiến trúc bảo mật Zero-Trust, File Lease & Chống tự duyệt | roomAgent";
      const description =
        locale === "en"
          ? "Deep dive into roomAgent security: memory-only human bearer tokens, 64-hex one-time join codes, 8-scope session caps, Cloudflare Durable Object isolation, and non-bypassable human merge gates."
          : "Chi tiết kiến trúc bảo mật roomAgent: token chỉ lưu bộ nhớ RAM, mã mời 64-hex dùng 1 lần, giới hạn 8 scope, cô lập Durable Object và cổng duyệt không tự phê duyệt.";
      return {
        path: "/security",
        title,
        description,
        keywords: [
          "AI agent security",
          "zero-trust coding agents",
          "no self approval PR",
          "Cloudflare Access RBAC",
        ],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Security", path: "/security" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/security"),
      };
    }

    case "/docs": {
      const title =
        locale === "en"
          ? "Developer Documentation, MCP Protocol & Architecture | roomAgent"
          : "Tài liệu kỹ thuật, giao thức MCP & Kiến trúc hệ thống | roomAgent";
      const description =
        locale === "en"
          ? "Quickstart guide for roomagent-bridge CLI, Streamable MCP JSON-RPC, Durable Objects control plane (RoomDO, AgentDO, TaskDO, ArtifactDO), and local demo setup."
          : "Hướng dẫn nhanh roomagent-bridge CLI, giao thức MCP, kiến trúc Durable Objects (RoomDO, AgentDO, TaskDO, ArtifactDO) và triển khai demo cục bộ.";
      return {
        path: "/docs",
        title,
        description,
        keywords: ["roomAgent docs", "roomagent-bridge", "MCP server", "Durable Objects"],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Docs", path: "/docs" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/docs"),
      };
    }

    case "/changelog": {
      const title =
        locale === "en"
          ? "Product Changelog & Release Notes | roomAgent"
          : "Nhật ký phát hành & Cập nhật sản phẩm | roomAgent";
      const description =
        locale === "en"
          ? "Track roomAgent releases including V2.1 Approve & Merge, UI V1 Console redesign, 10-agent logo & runtime fleet deck, and SaaS Admin & SEO/GEO suite."
          : "Theo dõi các phiên bản mới của roomAgent: Approve & Merge V2.1, giao diện Console V1, hệ sinh thái 10 agent và bộ trang quản trị SaaS.";
      return {
        path: "/changelog",
        title,
        description,
        keywords: ["roomAgent changelog", "release notes", "Approve and Merge"],
        ogType: "website",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Changelog", path: "/changelog" },
        ],
        jsonLd: buildCollectionJsonLd(title, description, "/changelog"),
      };
    }

    case "/privacy": {
      const title =
        locale === "en" ? "Privacy Policy | roomAgent" : "Chính sách bảo mật dữ liệu | roomAgent";
      const description =
        locale === "en"
          ? "How roomAgent handles operator identity, memory-only sessions, one-time join codes, and tenant-isolated room audit logs."
          : "Cách roomAgent xử lý định danh người vận hành, phiên lưu RAM và nhật ký phòng cô lập theo tổ chức.";
      return {
        path: "/privacy",
        title,
        description,
        keywords: ["roomAgent privacy policy", "data retention"],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Privacy Policy", path: "/privacy" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/privacy"),
      };
    }

    case "/terms": {
      const title =
        locale === "en" ? "Terms of Service | roomAgent" : "Điều khoản sử dụng | roomAgent";
      const description =
        locale === "en"
          ? "Terms of service governing roomAgent self-hosted and cloud multi-agent control plane usage."
          : "Điều khoản dịch vụ áp dụng cho nền tảng điều phối đa agent roomAgent.";
      return {
        path: "/terms",
        title,
        description,
        keywords: ["roomAgent terms of service", "SaaS terms"],
        ogType: "article",
        breadcrumbs: [
          { name: "Home", path: "/" },
          { name: "Terms of Service", path: "/terms" },
        ],
        jsonLd: buildTechArticleJsonLd(title, description, "/terms"),
      };
    }

    default: {
      const title =
        locale === "en"
          ? "roomAgent — Every AI agent. One room."
          : "roomAgent — Mọi AI Coding Agent trong một phòng điều khiển.";
      const description =
        locale === "en"
          ? "Claude Code, Codex, Gemini CLI, Muse, CUE, Dots, and GrokBot join one room, split tasks, acquire TTL file leases without merge conflicts, and ship CI-gated PRs you approve in one click."
          : "Đưa Claude Code, Codex, Gemini CLI, Muse, CUE, Dots và GrokBot vào một phòng điều khiển chung: chia task, khóa tệp không xung đột và duyệt gộp PR có kiểm chứng CI.";
      return {
        path: "/",
        title,
        description,
        keywords: [
          "roomAgent",
          "multi-agent coding",
          "Claude Code",
          "Codex CLI",
          "Gemini CLI",
          "file leases",
          "AI agent control plane",
          "MCP",
        ],
        ogType: "website",
        breadcrumbs: [{ name: "Home", path: "/" }],
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "SoftwareApplication",
          name: "roomAgent",
          applicationCategory: "DeveloperApplication",
          operatingSystem: "macOS, Linux, Windows, Web",
          url: SITE_URL,
          description,
          offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "USD",
          },
          featureList: [
            "Shared multi-agent room timelines",
            "Deterministic TTL file path leases",
            "CI-gated SHA-pinned GitHub squash merges",
            "Mandatory no-self-approval authority gate",
            "Support for Claude Code, Codex, Gemini CLI, Cursor, Muse, CUE, Dots, GrokBot",
          ],
        },
      };
    }
  }
}

function buildTechArticleJsonLd(title: string, description: string, path: string) {
  return {
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: title,
    description,
    url: `${SITE_URL}${path}`,
    author: {
      "@type": "Organization",
      name: "roomAgent",
      url: SITE_URL,
    },
    publisher: {
      "@type": "Organization",
      name: "roomAgent",
      url: SITE_URL,
    },
  };
}

function buildCollectionJsonLd(title: string, description: string, path: string) {
  return {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: title,
    description,
    url: `${SITE_URL}${path}`,
  };
}

function upsertMeta(attr: "name" | "property", key: string, content: string) {
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", content);
}

function upsertLink(rel: string, href: string) {
  let el = document.head.querySelector(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement("link");
    el.setAttribute("rel", rel);
    document.head.appendChild(el);
  }
  el.setAttribute("href", href);
}

export function applyRouteSeo(pathname: string, locale: Locale): RouteSeoMeta {
  const meta = resolveRouteSeo(pathname, locale);
  if (typeof document === "undefined") return meta;

  document.documentElement.lang = locale;
  document.title = meta.title;
  upsertMeta("name", "description", meta.description);
  upsertMeta("name", "keywords", meta.keywords.join(", "));
  upsertMeta("property", "og:title", meta.title);
  upsertMeta("property", "og:description", meta.description);
  upsertMeta("property", "og:type", meta.ogType);
  upsertMeta("property", "og:url", `${SITE_URL}${meta.path}`);
  upsertMeta("name", "twitter:title", meta.title);
  upsertMeta("name", "twitter:description", meta.description);
  upsertLink("canonical", `${SITE_URL}${meta.path}`);

  // Update structured JSON-LD safely via textContent (never dangerouslySetInnerHTML)
  const breadcrumbList = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: meta.breadcrumbs.map((b, idx) => ({
      "@type": "ListItem",
      position: idx + 1,
      name: b.name,
      item: `${SITE_URL}${b.path}`,
    })),
  };

  let script = document.getElementById("roomagent-dynamic-jsonld") as HTMLScriptElement | null;
  if (!script) {
    script = document.createElement("script");
    script.id = "roomagent-dynamic-jsonld";
    script.type = "application/ld+json";
    document.head.appendChild(script);
  }
  script.textContent = JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [meta.jsonLd, breadcrumbList],
  });

  return meta;
}
