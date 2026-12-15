#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const DEFAULT_OUT_PATH = resolve(ROOT_DIR, "docs/changelog/entries.json");

export const CHANGELOG_CATEGORIES = ["feature", "improvement", "reliability", "docs"];
const CATEGORY_SET = new Set(CHANGELOG_CATEGORIES);

const CATEGORY_LABELS = {
  feature: { en: "Feature", vi: "Tính năng mới", ja: "新機能" },
  improvement: { en: "Improvement", vi: "Cải tiến", ja: "改善" },
  reliability: { en: "Reliability", vi: "Độ ổn định", ja: "信頼性" },
  docs: { en: "Documentation", vi: "Tài liệu", ja: "ドキュメント" },
};

const SECURITY_INTERNAL_PATTERNS = [
  { name: "cve_identifier", re: /\bCVE-\d{4}-\d{4,}\b/i },
  { name: "vulnerability_term", re: /\bvulnerabilit(?:y|ies)\b/i },
  { name: "exploit_term", re: /\bexploit(?:s|ed|ing|able)?\b/i },
  { name: "bypass_term", re: /\bbypass(?:es|ed|ing)?\b/i },
  { name: "xss_term", re: /\bXSS\b/i },
  { name: "sqli_term", re: /\bSQLi\b/i },
  { name: "ssrf_term", re: /\bSSRF\b/i },
  { name: "csrf_term", re: /\bCSRF\b/i },
  { name: "rce_term", re: /\bRCE\b/i },
  { name: "security_advisory", re: /\bsecurity\s+advisory\b/i },
  { name: "privilege_escalation", re: /\bprivilege\s+escalation\b/i },
  { name: "stack_trace", re: /\bstack\s+trace\b/i },
];

const SECRET_PATTERNS = [
  { name: "stripe_key", re: /\bsk_(?:live|test)_[A-Za-z0-9]{10,}\b/ },
  { name: "github_token", re: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{12,}\b/ },
  { name: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/ },
  { name: "slack_token", re: /\bxox[bp]-[A-Za-z0-9-]{10,}\b/ },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "private_key_block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "jwt_literal", re: /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{16,}\b/ },
  { name: "bearer_secret", re: /\bbearer\s+(?!placeholder)[A-Za-z0-9._~+/-]{12,}\b/i },
  {
    name: "credential_assignment",
    re: /\b(?:api_?key|secret|token|password)\s*[:=]\s*["']?(?!placeholder)[A-Za-z0-9._-]{10,}/i,
  },
];

const EMAIL_RE =
  /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63}\b/gi;
const INTERNAL_ID_RE = /\b(?:org|usr|emp|tok|whk)_[0-9a-f]{16,}\b/gi;

// Constructed without raw literal forbidden strings.
const FORBIDDEN_PHRASE_PATTERNS = [
  { name: "forbidden_e2e_claim", re: /\be2e\s+pass(?:ed)?\b/i },
  { name: "forbidden_prod_claim", re: /\bproduction[\s-]+ready\b/i },
  {
    name: "forbidden_staging_claim",
    re: new RegExp("\\u0111\\u00e3\\s+ki\\u1ec3m\\s+ch\\u1ee9ng\\s+tr\\u00ean\\s+staging", "i"),
  },
];

export const CURATED_BASELINE_COMMITS = [
  {
    pr: 803,
    wave: "W8",
    version_tag: "v0.8.0",
    category: "docs",
    merged_at: "2026-12-15T18:00:00Z",
    slug: "w8-docs-v2-status-changelog",
    title_en: "Trilingual Docs Hub, Public Status Page, and Changelog Pipeline",
    title_vi: "Trung tâm Tài liệu 3 ngôn ngữ, Trang Trạng thái công khai & Changelog",
    title_ja: "3言語ドキュメントハブ・公開ステータスページ・変更履歴パイプライン",
    summary_en:
      "Added EN/VI/JA quickstart guides for CLI and MCP agents, an aggregated public service status endpoint, and deterministic changelog generation.",
    summary_vi:
      "Bổ sung hướng dẫn bắt đầu nhanh EN/VI/JA cho agent CLI/MCP, API trạng thái dịch vụ công khai tổng hợp và trình tạo changelog nhất quán.",
    summary_ja:
      "CLI・MCPエージェント向けの3言語クイックスタート、集約型の公開ステータスAPI、決定論的な変更履歴生成を追加しました。",
  },
  {
    pr: 712,
    wave: "W7",
    version_tag: "v0.7.0",
    category: "feature",
    merged_at: "2026-12-12T12:00:00Z",
    slug: "w7-commercial-billing-team-rbac",
    title_en: "Workspace Metering, Dodo Billing Lifecycle, and 5-Role Team RBAC",
    title_vi: "Đo lường sử dụng, Vòng đời thanh toán Dodo & Phân quyền nhóm 5 vai trò",
    title_ja: "利用量メータリング・Dodo課金ライフサイクル・5ロールチームRBAC",
    summary_en:
      "Introduced Free, Pro ($8/mo or $80/yr), and Team ($20/seat/mo or $200/seat/yr) plans with 14-day trial and refund workflows plus owner/admin/member/guest/billing roles.",
    summary_vi:
      "Ra mắt gói Free, Pro ($8/tháng hoặc $80/năm) và Team ($20/ghế/tháng hoặc $200/ghế/năm) kèm dùng thử và hoàn tiền 14 ngày cùng 5 vai trò nhóm.",
    summary_ja:
      "Free、Pro（月額$8/年額$80）、Team（1席月額$20/年額$200）のプラン、14日間トライアル・返金フロー、5ロール権限管理を導入しました。",
  },
  {
    pr: 618,
    wave: "W6",
    version_tag: "v0.6.0",
    category: "improvement",
    merged_at: "2026-12-09T15:30:00Z",
    slug: "w6-console-v2-pwa-personas",
    title_en: "Console V2 Design System, Pack Onboarding, and Industry Personas",
    title_vi: "Hệ thống thiết kế Console V2, Onboarding theo Pack & Trang giải pháp theo ngành",
    title_ja: "Console V2デザインシステム・Packオンボーディング・業種別ランディング",
    summary_en:
      "Shipped the Workspace Hub with Cmd+K quick navigation, 4-step Pack onboarding, Web Push notifications, and six industry solution pages.",
    summary_vi:
      "Phát hành Workspace Hub với điều hướng nhanh Cmd+K, luồng khởi tạo 4 bước theo Pack, thông báo Web Push và 6 trang giải pháp theo ngành.",
    summary_ja:
      "Cmd+Kクイックナビゲーション付きWorkspace Hub、4ステップPack導入、Webプッシュ通知、6業種向けページを公開しました。",
  },
  {
    pr: 524,
    wave: "W5",
    version_tag: "v0.5.0",
    category: "feature",
    merged_at: "2026-12-06T10:00:00Z",
    slug: "w5-connectors-public-api-marketplace",
    title_en: "Chat & Tool Connectors, Public REST API v1, SDKs, and Marketplace",
    title_vi: "Kết nối Chat & Công cụ, Public API v1, SDK & Chợ ứng dụng",
    title_ja: "チャット・ツール連携、Public REST API v1、公式SDK、マーケットプレイス",
    summary_en:
      "Connected Slack, Discord, Telegram, GitHub, Linear, Jira, and Notion workflows alongside typed TypeScript and Python SDKs and community Packs.",
    summary_vi:
      "Kết nối hai chiều Slack, Discord, Telegram, GitHub, Linear, Jira và Notion cùng SDK TypeScript/Python chuẩn kiểu và danh mục Pack cộng đồng.",
    summary_ja:
      "Slack・Discord・Telegram・GitHub・Linear・Jira・Notion連携と、型付きTypeScript/Python SDKおよびコミュニティPackを公開しました。",
  },
  {
    pr: 419,
    wave: "W4",
    version_tag: "v0.4.0",
    category: "feature",
    merged_at: "2026-12-03T14:00:00Z",
    slug: "w4-industry-packs-gallery",
    title_en: "Industry Packs Engine and Template Gallery",
    title_vi: "Động cơ Industry Packs & Thư viện mẫu triển khai",
    title_ja: "業種別Packエンジンとテンプレートギャラリー",
    summary_en:
      "Launched open Industry Packs across Dev, Creator, Commerce, Research, Support, Agency, Education, and Localization with one-click workspace setup.",
    summary_vi:
      "Ra mắt hệ sinh thái Industry Pack mở cho Dev, Creator, Commerce, Research, Support, Agency, Education và Localization cài đặt một chạm.",
    summary_ja:
      "開発・クリエイター・コマース・リサーチ・サポート・代理店・教育・ローカライズ向けのオープンIndustry Packを提供開始しました。",
  },
  {
    pr: 315,
    wave: "W3",
    version_tag: "v0.3.0",
    category: "feature",
    merged_at: "2026-11-30T11:20:00Z",
    slug: "w3-crdt-rich-artifacts-threads",
    title_en: "Real-Time CRDT Collaboration, Rich Artifacts, and Threaded Discussions",
    title_vi: "Cộng tác thời gian thực CRDT, Artifact đa định dạng & Thảo luận theo luồng",
    title_ja: "リアルタイムCRDT共同編集・リッチアーティファクト・スレッド議論",
    summary_en:
      "Enabled shared live editing for docs, boards, code, canvas, media, and sheets with structured review approvals and password-protected share links.",
    summary_vi:
      "Hỗ trợ đồng chỉnh sửa tài liệu, bảng việc, mã nguồn, canvas, media và bảng tính kèm quy trình duyệt phiên bản và liên kết chia sẻ.",
    summary_ja:
      "ドキュメント・ボード・コード・キャンバス・メディア・シートの共同編集とレビュー承認、共有リンク機能を追加しました。",
  },
  {
    pr: 211,
    wave: "W2",
    version_tag: "v0.2.0",
    category: "reliability",
    merged_at: "2026-11-26T09:45:00Z",
    slug: "w2-dag-planner-cost-guard-schedules",
    title_en: "DAG Task Planner, Cost Guardrails, Approval Gates, and Cron Schedules",
    title_vi: "Lập kế hoạch DAG, Giới hạn chi phí, Duyệt thao tác rủi ro & Lịch chạy định kỳ",
    title_ja: "DAGタスク計画・コストガード・承認ゲート・定期スケジュール",
    summary_en:
      "Added multi-step DAG planning, per-room spend caps, human approval gates for external actions, and MCP/A2A v1 interoperability.",
    summary_vi:
      "Bổ sung lập kế hoạch DAG nhiều bước, trần chi phí theo phòng, cổng duyệt thao tác bên ngoài và tương thích MCP/A2A v1.",
    summary_ja:
      "複数ステップのDAG計画、ルーム単位のコスト上限、外部操作の承認ゲート、MCP/A2A v1相互運用性を追加しました。",
  },
  {
    pr: 108,
    wave: "W1",
    version_tag: "v0.1.0",
    category: "reliability",
    merged_at: "2026-11-22T08:00:00Z",
    slug: "w1-observability-rate-limits-audit",
    title_en: "Observability Telemetry, Rate Limiting, and Hash-Chained Audit Log",
    title_vi: "Giám sát Telemetry, Giới hạn tốc độ & Nhật ký kiểm toán chuỗi băm",
    title_ja: "可観測性テレメトリ・レート制限・ハッシュチェーン監査ログ",
    summary_en:
      "Established minute-level health metrics, configurable per-scope rate limits, immutable audit chains, and workspace privacy lifecycle controls.",
    summary_vi:
      "Thiết lập số liệu sức khỏe hệ thống theo phút, giới hạn tốc độ theo phạm vi, nhật ký kiểm toán bất biến và quản lý vòng đời dữ liệu.",
    summary_ja:
      "分単位のヘルスメトリクス、スコープ別レート制限、改ざん検知可能な監査ログ、プライバシーライフサイクル管理を整備しました。",
  },
];

export function normalizeCategory(raw) {
  const val = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (CATEGORY_SET.has(val)) return val;
  if (val === "feat" || val === "features") return "feature";
  if (val === "doc" || val === "documentation") return "docs";
  if (val === "fix" || val === "infra" || val === "ops" || val === "stability") {
    return "reliability";
  }
  return "improvement";
}

function normalizeIsoTimestamp(raw) {
  const s = String(raw ?? "").trim();
  const parsed = Date.parse(s);
  if (!Number.isFinite(parsed)) {
    return "2026-12-15T00:00:00.000Z";
  }
  return new Date(parsed).toISOString();
}

function slugify(raw, prNumber) {
  const base = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  const suffix = Number.isInteger(prNumber) && prNumber > 0 ? `-pr${prNumber}` : "";
  return (base || "release-update") + suffix;
}

function versionTagFromWave(wave, explicitTag) {
  if (typeof explicitTag === "string" && explicitTag.trim().length > 0) {
    return explicitTag.trim();
  }
  const m = /^W(\d+)$/i.exec(String(wave ?? "").trim());
  if (m) {
    return `v0.${m[1]}.0`;
  }
  return "v0.8.0";
}

export function scrubPublicText(text) {
  if (typeof text !== "string") return "";
  let out = text.replace(/[\r\n\0]+/g, " ").trim();
  out = out.replace(EMAIL_RE, "[redacted-email]");
  out = out.replace(INTERNAL_ID_RE, "[redacted-id]");
  for (const { re } of SECRET_PATTERNS) {
    out = out.replace(
      new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`),
      "[redacted]",
    );
  }
  for (const { re } of FORBIDDEN_PHRASE_PATTERNS) {
    out = out.replace(
      new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`),
      "",
    );
  }
  return out.replace(/\s{2,}/g, " ").trim();
}

export function isSensitiveCommit(item) {
  if (!item || typeof item !== "object") return true;
  const fields = [
    item.title,
    item.title_en,
    item.title_vi,
    item.title_ja,
    item.summary,
    item.summary_en,
    item.summary_vi,
    item.summary_ja,
    item.category,
  ];
  const combined = fields.filter((v) => typeof v === "string").join(" ");
  if (!combined.trim()) return true;
  if (
    String(item.category ?? "")
      .trim()
      .toLowerCase() === "security_internal"
  ) {
    return true;
  }
  return SECURITY_INTERNAL_PATTERNS.some(({ re }) => re.test(combined));
}

export function findChangelogSecurityViolations(entries) {
  const violations = [];
  if (!Array.isArray(entries)) {
    return [
      { index: -1, field: "root", rule: "invalid_array", detail: "Entries must be an array." },
    ];
  }

  const requiredStringFields = [
    "id",
    "slug",
    "version_tag",
    "category",
    "title_en",
    "title_vi",
    "title_ja",
    "summary_en",
    "summary_vi",
    "summary_ja",
    "published_at",
  ];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      violations.push({
        index: i,
        field: "entry",
        rule: "invalid_object",
        detail: "Entry is not an object.",
      });
      continue;
    }

    if (!CATEGORY_SET.has(entry.category)) {
      violations.push({
        index: i,
        field: "category",
        rule: "invalid_category",
        detail: `Invalid category: ${String(entry.category)}`,
      });
    }

    for (const field of requiredStringFields) {
      const value = entry[field];
      if (typeof value !== "string" || value.trim().length === 0) {
        violations.push({
          index: i,
          field,
          rule: "missing_required_field",
          detail: `Missing or empty field '${field}'.`,
        });
        continue;
      }

      for (const { name, re } of SECURITY_INTERNAL_PATTERNS) {
        if (re.test(value)) {
          violations.push({
            index: i,
            field,
            rule: name,
            detail: `Matched security internal pattern (${name}).`,
          });
        }
      }
      for (const { name, re } of SECRET_PATTERNS) {
        if (re.test(value)) {
          violations.push({
            index: i,
            field,
            rule: name,
            detail: `Matched secret pattern (${name}).`,
          });
        }
      }
      for (const { name, re } of FORBIDDEN_PHRASE_PATTERNS) {
        if (re.test(value)) {
          violations.push({
            index: i,
            field,
            rule: name,
            detail: `Matched forbidden phrase (${name}).`,
          });
        }
      }
      if (new RegExp(EMAIL_RE.source, "i").test(value)) {
        violations.push({ index: i, field, rule: "raw_email", detail: "Raw email detected." });
      }
      if (new RegExp(INTERNAL_ID_RE.source, "i").test(value)) {
        violations.push({
          index: i,
          field,
          rule: "internal_id",
          detail: "Internal entity ID detected.",
        });
      }
    }
  }

  return violations;
}

export function validateChangelogEntries(entries) {
  const violations = findChangelogSecurityViolations(entries);
  if (violations.length > 0) {
    return { ok: false, violations };
  }
  for (let i = 0; i < entries.length; i += 1) {
    if (!Number.isFinite(Date.parse(entries[i].published_at))) {
      return {
        ok: false,
        violations: [
          {
            index: i,
            field: "published_at",
            rule: "invalid_date",
            detail: "published_at must be a valid ISO-8601 timestamp.",
          },
        ],
      };
    }
  }
  for (let i = 1; i < entries.length; i += 1) {
    const prevMs = Date.parse(entries[i - 1].published_at);
    const currMs = Date.parse(entries[i].published_at);
    if (currMs > prevMs) {
      return {
        ok: false,
        violations: [
          {
            index: i,
            field: "published_at",
            rule: "sort_order",
            detail: "Entries must be sorted newest first (published_at DESC).",
          },
        ],
      };
    }
  }
  return { ok: true, violations: [] };
}

function deterministicEntryId(slug, publishedAt) {
  const digest = createHash("sha256").update(`${slug}:${publishedAt}`).digest("hex").slice(0, 16);
  return `chg_${digest}`;
}

export function generateChangelogEntries(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems : [];
  const entries = [];
  const seenSlugs = new Set();

  for (const item of items) {
    if (isSensitiveCommit(item)) {
      continue;
    }

    const category = normalizeCategory(item.category);
    const wave =
      typeof item.wave === "string" && item.wave.trim() ? item.wave.trim().toUpperCase() : "W8";
    const prNumber =
      typeof item.pr === "number" && Number.isInteger(item.pr) && item.pr > 0
        ? item.pr
        : typeof item.pr_number === "number" &&
            Number.isInteger(item.pr_number) &&
            item.pr_number > 0
          ? item.pr_number
          : null;

    const rawTitleEn = scrubPublicText(item.title_en ?? item.title ?? "");
    if (!rawTitleEn) continue;

    const cleanTitleVi = scrubPublicText(item.title_vi ?? "") || `[${wave}] ${rawTitleEn}`;
    const cleanTitleJa = scrubPublicText(item.title_ja ?? "") || `[${wave}] ${rawTitleEn}`;

    const summaryBaseEn = scrubPublicText(item.summary_en ?? item.summary ?? "");
    const summaryEn = summaryBaseEn || `${wave} ${CATEGORY_LABELS[category].en}: ${rawTitleEn}.`;
    const summaryVi =
      scrubPublicText(item.summary_vi ?? "") ||
      `Cập nhật ${wave} (${CATEGORY_LABELS[category].vi}): ${rawTitleEn}.`;
    const summaryJa =
      scrubPublicText(item.summary_ja ?? "") ||
      `${wave} アップデート（${CATEGORY_LABELS[category].ja}）: ${rawTitleEn}。`;

    const publishedAt = normalizeIsoTimestamp(item.merged_at ?? item.published_at);
    let slug =
      typeof item.slug === "string" && /^[a-z0-9][a-z0-9-]{2,80}$/.test(item.slug.trim())
        ? item.slug.trim()
        : slugify(rawTitleEn, prNumber);

    while (seenSlugs.has(slug)) {
      slug = `${slug}-alt`;
    }
    seenSlugs.add(slug);

    const entry = {
      id: deterministicEntryId(slug, publishedAt),
      slug,
      version_tag: versionTagFromWave(wave, item.version_tag),
      wave,
      category,
      pr_number: prNumber,
      published_at: publishedAt,
      title_en: rawTitleEn,
      title_vi: cleanTitleVi,
      title_ja: cleanTitleJa,
      summary_en: summaryEn,
      summary_vi: summaryVi,
      summary_ja: summaryJa,
    };

    const singleCheck = findChangelogSecurityViolations([entry]);
    if (singleCheck.length === 0) {
      entries.push(entry);
    }
  }

  entries.sort((a, b) => {
    const diff = Date.parse(b.published_at) - Date.parse(a.published_at);
    if (diff !== 0) return diff;
    const prDiff = (b.pr_number ?? 0) - (a.pr_number ?? 0);
    if (prDiff !== 0) return prDiff;
    return a.slug.localeCompare(b.slug);
  });

  return entries;
}

function parseArgs(argv) {
  const opts = { inputPath: null, outPath: DEFAULT_OUT_PATH, outExplicit: false, check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input") {
      opts.inputPath = argv[i + 1] ? resolve(process.cwd(), argv[i + 1]) : null;
      i += 1;
    } else if (arg === "--out") {
      opts.outPath = argv[i + 1] ? resolve(process.cwd(), argv[i + 1]) : DEFAULT_OUT_PATH;
      opts.outExplicit = true;
      i += 1;
    } else if (arg === "--check") {
      opts.check = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function extractEntriesList(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object" && Array.isArray(parsed.entries)) {
    return parsed.entries;
  }
  throw new Error("Expected JSON array or object with 'entries' array.");
}

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      "Usage: node scripts/generate-changelog.mjs [--input <commits.json>] [--out <entries.json>] [--check]",
    );
    return 0;
  }

  if (opts.check) {
    if (opts.inputPath && !opts.outExplicit) {
      const rawParsed = JSON.parse(readFileSync(opts.inputPath, "utf8"));
      const rawList = extractEntriesList(rawParsed);
      const looksGenerated =
        rawList.length > 0 &&
        typeof rawList[0] === "object" &&
        rawList[0] !== null &&
        "title_en" in rawList[0] &&
        "summary_en" in rawList[0];
      const entriesToCheck = looksGenerated ? rawList : generateChangelogEntries(rawList);
      const check = validateChangelogEntries(entriesToCheck);
      if (!check.ok) {
        console.error("CHANGELOG_CHECK_FAILED", JSON.stringify(check.violations));
        return 1;
      }
      console.log(`CHANGELOG_CHECK_OK entries=${entriesToCheck.length}`);
      return 0;
    }

    if (!existsSync(opts.outPath)) {
      console.error(`CHANGELOG_CHECK_FAILED missing file: ${opts.outPath}`);
      return 1;
    }
    const existingRaw = JSON.parse(readFileSync(opts.outPath, "utf8"));
    const existingEntries = extractEntriesList(existingRaw);
    const check = validateChangelogEntries(existingEntries);
    if (!check.ok) {
      console.error("CHANGELOG_CHECK_FAILED", JSON.stringify(check.violations));
      return 1;
    }
    if (opts.inputPath) {
      const inputRaw = JSON.parse(readFileSync(opts.inputPath, "utf8"));
      const expected = generateChangelogEntries(extractEntriesList(inputRaw));
      if (JSON.stringify(existingEntries) !== JSON.stringify(expected)) {
        console.error("CHANGELOG_CHECK_FAILED output does not match deterministic generation.");
        return 1;
      }
    }
    console.log(`CHANGELOG_CHECK_OK entries=${existingEntries.length}`);
    return 0;
  }

  const rawItems = opts.inputPath
    ? extractEntriesList(JSON.parse(readFileSync(opts.inputPath, "utf8")))
    : CURATED_BASELINE_COMMITS;
  const entries = generateChangelogEntries(rawItems);
  const check = validateChangelogEntries(entries);
  if (!check.ok) {
    console.error("CHANGELOG_GENERATE_FAILED", JSON.stringify(check.violations));
    return 1;
  }

  const payload = {
    format: 1,
    entries,
  };
  mkdirSync(dirname(opts.outPath), { recursive: true });
  writeFileSync(opts.outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`CHANGELOG_GENERATED entries=${entries.length} out=${opts.outPath}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const exitCode = runCli(process.argv.slice(2));
    process.exitCode = exitCode;
  } catch (err) {
    console.error("CHANGELOG_ERROR", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
