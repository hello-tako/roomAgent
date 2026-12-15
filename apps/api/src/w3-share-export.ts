import { redactSecrets, sameSecret, sha256Hex } from "@ai-company/domain";
import type { Context } from "hono";
import { randomHex } from "./gateway-auth";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const SHARE_TOKEN_RE = /^shr_[0-9a-f]{32}$/;
const SHARE_ID_RE = /^shr_[0-9a-f]{32}$/;
const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const DEFAULT_TTL_HOURS = 72;
const MIN_TTL_HOURS = 1;
const MAX_TTL_HOURS = 720;
const MIN_PASSWORD_LEN = 8;
const MAX_PASSWORD_LEN = 256;
const SHARE_PW_MAX_ATTEMPTS = 5;
const SHARE_PW_WINDOW_MS = 300_000;
const PDF_WRAP_COLS = 84;
const PDF_LINES_PER_PAGE = 48;

const encoder = new TextEncoder();

interface RichArtifactRow {
  id: string;
  org_id: string;
  room_id: string;
  kind: "doc" | "board" | "code" | "canvas" | "media" | "sheet";
  title: string;
  doc_id: string | null;
  content_json: string;
  r2_key: string | null;
  mime_type: string | null;
  byte_size: number | null;
  sha256: string | null;
  linked_pr_url: string | null;
  review_status: string;
  current_version: number;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
  plain_text?: string | null;
}

interface ArtifactCommentRow {
  id: string;
  artifact_id: string;
  anchor_kind: string;
  anchor_ref: string;
  body: string;
  resolved: number;
  author_type: "human" | "employee";
  author_id: string;
  created_at: string;
  updated_at: string;
}

interface ArtifactReviewRow {
  id: string;
  version: number;
  action: string;
  from_status: string;
  to_status: string;
  reviewer_type: string;
  reviewer_id: string;
  note: string | null;
  created_at: string;
}

interface ExternalShareRow {
  id: string;
  org_id: string;
  room_id: string;
  artifact_id: string;
  token_hash: string;
  password_salt: string | null;
  password_hash: string | null;
  allow_export: number;
  expires_at: string;
  revoked_at: string | null;
  view_count: number;
  last_viewed_at: string | null;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
}

export interface DeterministicPdfInput {
  title: string;
  kind: string;
  status: string;
  version: number;
  bodyText: string;
  comments?: Array<{ anchor_ref: string; body: string }>;
}

export interface ArtifactMarkdownInput {
  id: string;
  kind: string;
  title: string;
  review_status: string;
  version: number;
  updated_at: string;
  content?: Record<string, unknown>;
  content_json?: string;
  plain_text?: string | null;
  linked_pr_url?: string | null;
  mime_type?: string | null;
  byte_size?: number | null;
  sha256?: string | null;
  comments?: Array<{
    anchor_kind?: string;
    anchor_ref: string;
    body: string;
    resolved?: number | boolean;
    author_type?: string;
    created_at?: string;
  }>;
  reviews?: Array<{
    version?: number;
    action: string;
    from_status?: string;
    to_status?: string;
    note?: string | null;
    created_at?: string;
  }>;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/** Computes standard IEEE 802.3 CRC-32 checksum over raw bytes. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sanitizePdfAscii(raw: string): string {
  const normalized = raw.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll("\t", "  ");
  let out = "";
  for (const ch of normalized) {
    const code = ch.charCodeAt(0);
    if (ch === "\n" || (code >= 0x20 && code <= 0x7e)) {
      out += ch;
    }
  }
  return out;
}

function wrapAsciiText(raw: string, maxCols = PDF_WRAP_COLS): string[] {
  const clean = sanitizePdfAscii(raw);
  const rawLines = clean.split("\n");
  const wrapped: string[] = [];

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      wrapped.push("");
      continue;
    }
    let remaining = rawLine;
    while (remaining.length > maxCols) {
      let splitAt = remaining.lastIndexOf(" ", maxCols);
      if (splitAt <= Math.floor(maxCols * 0.4)) {
        splitAt = maxCols;
      }
      wrapped.push(remaining.slice(0, splitAt).trimEnd());
      remaining = remaining.slice(splitAt).trimStart();
    }
    if (remaining.length > 0) {
      wrapped.push(remaining);
    }
  }

  return wrapped;
}

function escapePdfLiteral(line: string): string {
  return line.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function buildPdfPageStream(lines: readonly string[]): string {
  const commands: string[] = ["BT", "/F1 11 Tf", "50 750 Td", "14 TL"];
  if (lines.length === 0) {
    commands.push("() Tj");
  } else {
    commands.push(`(${escapePdfLiteral(lines[0]!)}) Tj`);
    for (let i = 1; i < lines.length; i += 1) {
      commands.push("T*");
      commands.push(`(${escapePdfLiteral(lines[i]!)}) Tj`);
    }
  }
  commands.push("ET");
  return `${commands.join("\n")}\n`;
}

/**
 * Builds a deterministic, standards-compliant `%PDF-1.4` binary using Helvetica Type1 font
 * and exact byte-offset 20-char zero-padded `xref` entries.
 */
export function buildDeterministicPdf(input: DeterministicPdfInput): Uint8Array {
  const headerLines = [
    ...wrapAsciiText(input.title || "Untitled Artifact"),
    ...wrapAsciiText(`Kind: ${input.kind} | Status: ${input.status} | Version: v${input.version}`),
    "------------------------------------------------------------------------------------",
    "",
  ];
  const bodyLines = wrapAsciiText(input.bodyText || "(empty)");
  const commentLines: string[] = [];
  if (input.comments && input.comments.length > 0) {
    commentLines.push("", `Comments (${input.comments.length}):`);
    for (const comment of input.comments) {
      commentLines.push(...wrapAsciiText(`- [${comment.anchor_ref}] ${comment.body}`));
    }
  }

  const allLines = [...headerLines, ...bodyLines, ...commentLines];
  const pages: string[][] = [];
  for (let i = 0; i < allLines.length; i += PDF_LINES_PER_PAGE) {
    pages.push(allLines.slice(i, i + PDF_LINES_PER_PAGE));
  }
  if (pages.length === 0) {
    pages.push([""]);
  }

  // Reserve 1=Catalog, 2=Pages, 3=Page1, 4=Helvetica Font, 5=Contents1, then pairs (Page, Contents).
  const pageObjIds: number[] = [];
  const contentObjIds: number[] = [];
  for (let p = 0; p < pages.length; p += 1) {
    if (p === 0) {
      pageObjIds.push(3);
      contentObjIds.push(5);
    } else {
      const base = 6 + (p - 1) * 2;
      pageObjIds.push(base);
      contentObjIds.push(base + 1);
    }
  }

  const totalObjects = pages.length === 1 ? 5 : 5 + (pages.length - 1) * 2;
  const bodies = new Map<number, string>();
  bodies.set(1, "<< /Type /Catalog /Pages 2 0 R >>");
  bodies.set(
    2,
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`,
  );
  bodies.set(4, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  for (let p = 0; p < pages.length; p += 1) {
    const pageId = pageObjIds[p]!;
    const contentId = contentObjIds[p]!;
    const stream = buildPdfPageStream(pages[p]!);
    const streamByteLen = encoder.encode(stream).byteLength;

    bodies.set(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    bodies.set(contentId, `<< /Length ${streamByteLen} >>\nstream\n${stream}endstream`);
  }

  const chunks: Uint8Array[] = [];
  const pushText = (text: string): number => {
    const bytes = encoder.encode(text);
    chunks.push(bytes);
    return bytes.byteLength;
  };

  let offset = pushText("%PDF-1.4\n");
  const xrefOffsets = new Map<number, number>();

  for (let id = 1; id <= totalObjects; id += 1) {
    xrefOffsets.set(id, offset);
    offset += pushText(`${id} 0 obj\n${bodies.get(id)!}\nendobj\n`);
  }

  const xrefStart = offset;
  pushText(`xref\n0 ${totalObjects + 1}\n`);
  pushText("0000000000 65535 f \n");
  for (let id = 1; id <= totalObjects; id += 1) {
    const entryOffset = xrefOffsets.get(id) ?? 0;
    pushText(`${String(entryOffset).padStart(10, "0")} 00000 n \n`);
  }

  pushText(
    `trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`,
  );

  const totalLen = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function parseContentObj(input: {
  content?: Record<string, unknown>;
  content_json?: string;
}): Record<string, unknown> {
  if (input.content && typeof input.content === "object" && !Array.isArray(input.content)) {
    return input.content;
  }
  if (typeof input.content_json === "string") {
    try {
      const parsed: unknown = JSON.parse(input.content_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function formatBoardMarkdown(content: Record<string, unknown>): string {
  const columns = Array.isArray(content.columns) ? content.columns : [];
  if (columns.length > 0) {
    const sections: string[] = [];
    for (const col of columns) {
      if (!col || typeof col !== "object") continue;
      const colObj = col as Record<string, unknown>;
      const colTitle = String(colObj.title ?? colObj.name ?? colObj.id ?? "Column");
      sections.push(`## ${colTitle}`);
      const cards = Array.isArray(colObj.cards) ? colObj.cards : [];
      if (cards.length === 0) {
        sections.push("_No cards._");
      } else {
        for (const card of cards) {
          if (typeof card === "string") {
            sections.push(`- ${card}`);
          } else if (card && typeof card === "object") {
            const c = card as Record<string, unknown>;
            const title = String(c.title ?? c.text ?? c.id ?? "Card");
            const desc =
              typeof c.description === "string" && c.description ? ` — ${c.description}` : "";
            sections.push(`- **${title}**${desc}`);
          }
        }
      }
      sections.push("");
    }
    return sections.join("\n").trim();
  }
  const cards = Array.isArray(content.cards) ? content.cards : [];
  if (cards.length > 0) {
    return cards
      .map((card) => {
        if (typeof card === "string") return `- ${card}`;
        if (card && typeof card === "object") {
          const c = card as Record<string, unknown>;
          return `- [${String(c.column ?? c.status ?? "card")}] ${String(c.title ?? c.text ?? "")}`;
        }
        return `- ${String(card)}`;
      })
      .join("\n");
  }
  return `\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\``;
}

function formatCanvasMarkdown(content: Record<string, unknown>): string {
  const nodes = Array.isArray(content.nodes) ? content.nodes : [];
  const edges = Array.isArray(content.edges)
    ? content.edges
    : Array.isArray(content.connectors)
      ? content.connectors
      : [];
  if (nodes.length === 0 && edges.length === 0) {
    return `\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\``;
  }
  const lines: string[] = ["## Canvas Nodes"];
  if (nodes.length === 0) {
    lines.push("_No nodes._");
  } else {
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const n = node as Record<string, unknown>;
      const id = String(n.id ?? "node");
      const kind = String(n.type ?? n.kind ?? "node");
      const label = String(n.label ?? n.text ?? n.title ?? "");
      lines.push(`- \`${id}\` (${kind})${label ? `: ${label}` : ""}`);
    }
  }
  if (edges.length > 0) {
    lines.push("", "## Connectors");
    for (const edge of edges) {
      if (!edge || typeof edge !== "object") continue;
      const e = edge as Record<string, unknown>;
      const from = String(e.from ?? e.source ?? "?");
      const to = String(e.to ?? e.target ?? "?");
      const label = typeof e.label === "string" && e.label ? ` (${e.label})` : "";
      lines.push(`- ${from} -> ${to}${label}`);
    }
  }
  return lines.join("\n");
}

function formatSheetMarkdown(content: Record<string, unknown>): string {
  const rows = Array.isArray(content.rows) ? content.rows : [];
  if (rows.length > 0 && Array.isArray(rows[0])) {
    const tableRows = rows.map((row) =>
      (Array.isArray(row) ? row : [row]).map((cell) =>
        String(cell ?? "")
          .replaceAll("|", "\\|")
          .replaceAll("\n", " "),
      ),
    );
    const colCount = Math.max(...tableRows.map((r) => r.length), 1);
    const padRow = (r: string[]) => {
      const padded = [...r];
      while (padded.length < colCount) padded.push("");
      return `| ${padded.join(" | ")} |`;
    };
    const header = padRow(tableRows[0]!);
    const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
    const body = tableRows.slice(1).map(padRow);
    return [header, sep, ...body].join("\n");
  }

  const cells =
    content.cells && typeof content.cells === "object" && !Array.isArray(content.cells)
      ? (content.cells as Record<string, unknown>)
      : null;
  if (cells && Object.keys(cells).length > 0) {
    const entries = Object.entries(cells).sort(([a], [b]) => a.localeCompare(b));
    const lines = ["| Cell | Value |", "| --- | --- |"];
    for (const [ref, rawVal] of entries) {
      const val =
        rawVal && typeof rawVal === "object" && "value" in (rawVal as Record<string, unknown>)
          ? (rawVal as Record<string, unknown>).value
          : rawVal;
      lines.push(`| ${ref} | ${String(val ?? "").replaceAll("|", "\\|")} |`);
    }
    return lines.join("\n");
  }

  return `\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\``;
}

function formatCodeMarkdown(
  content: Record<string, unknown>,
  linkedPrUrl: string | null | undefined,
): string {
  const lines: string[] = [];
  const filePath = content.file_path ?? content.path;
  if (typeof filePath === "string" && filePath.trim()) {
    lines.push(`**File:** \`${filePath.trim()}\``);
  }
  const prUrl =
    typeof content.linked_pr_url === "string" && content.linked_pr_url
      ? content.linked_pr_url
      : linkedPrUrl;
  if (typeof prUrl === "string" && prUrl.trim()) {
    lines.push(`**PR:** ${prUrl.trim()}`);
  }
  const diff = content.diff ?? content.patch;
  const code = content.code ?? content.content ?? content.text;
  const lang = typeof content.language === "string" ? content.language : "";
  if (typeof diff === "string" && diff.trim()) {
    lines.push("", "```diff", diff.trimEnd(), "```");
  } else if (typeof code === "string") {
    lines.push("", `\`\`\`${lang}`, code.trimEnd(), "```");
  } else {
    lines.push("", "```json", JSON.stringify(content, null, 2), "```");
  }
  return lines.join("\n").trim();
}

function formatMediaMarkdown(
  input: ArtifactMarkdownInput,
  content: Record<string, unknown>,
): string {
  const lines: string[] = [];
  const mime = content.mime_type ?? input.mime_type;
  const size = content.byte_size ?? input.byte_size;
  const digest = content.sha256 ?? input.sha256;
  const caption = content.caption ?? content.alt ?? content.description;
  if (typeof mime === "string") lines.push(`- **MIME Type:** \`${mime}\``);
  if (typeof size === "number") lines.push(`- **Size:** ${size} bytes`);
  if (typeof digest === "string") lines.push(`- **SHA-256:** \`${digest}\``);
  if (typeof caption === "string" && caption.trim()) lines.push("", caption.trim());
  if (lines.length === 0) {
    return `\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\``;
  }
  return lines.join("\n");
}

function formatArtifactBodyByKind(input: ArtifactMarkdownInput): string {
  const content = parseContentObj(input);
  switch (input.kind) {
    case "doc": {
      const text =
        content.markdown ??
        content.text ??
        content.body ??
        content.content ??
        input.plain_text ??
        "";
      return typeof text === "string" ? text : JSON.stringify(content, null, 2);
    }
    case "code":
      return formatCodeMarkdown(content, input.linked_pr_url);
    case "board":
      return formatBoardMarkdown(content);
    case "canvas":
      return formatCanvasMarkdown(content);
    case "sheet":
      return formatSheetMarkdown(content);
    case "media":
      return formatMediaMarkdown(input, content);
    default:
      return `\`\`\`json\n${JSON.stringify(content, null, 2)}\n\`\`\``;
  }
}

/** Builds deterministic UTF-8 Markdown with YAML frontmatter, kind-specific body, and comments. */
export function buildArtifactMarkdown(input: ArtifactMarkdownInput): string {
  const lines: string[] = [
    "---",
    `id: ${JSON.stringify(input.id)}`,
    `kind: ${JSON.stringify(input.kind)}`,
    `title: ${JSON.stringify(input.title)}`,
    `review_status: ${JSON.stringify(input.review_status)}`,
    `version: ${input.version}`,
    `updated_at: ${JSON.stringify(input.updated_at)}`,
    "---",
    "",
    `# ${input.title}`,
    "",
    formatArtifactBodyByKind(input),
  ];

  if (input.reviews && input.reviews.length > 0) {
    lines.push("", "## Reviews");
    for (const review of input.reviews) {
      const notePart = review.note ? `: ${review.note}` : "";
      const ver = review.version !== undefined ? `v${review.version} ` : "";
      lines.push(`- ${ver}${review.action}${notePart}`);
    }
  }

  lines.push("", "## Comments");
  if (!input.comments || input.comments.length === 0) {
    lines.push("_No comments._");
  } else {
    for (const comment of input.comments) {
      const resolvedTag = comment.resolved ? "resolved" : "open";
      lines.push(`- [${comment.anchor_ref}] (${resolvedTag}) ${comment.body}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function sanitizeZipPath(name: string): string {
  const cleaned = name
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0 && segment !== "." && segment !== "..")
    .join("/");
  return cleaned || "file.bin";
}

function writeUint16LE(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true);
}

function writeUint32LE(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true);
}

/**
 * Builds a deterministic Stored (compression method 0) PKZIP archive with IEEE 802.3 CRC-32
 * checksums, local file headers, central directory, and EOCD record.
 */
export function buildDeterministicZip(
  files: ReadonlyArray<{ name: string; data: Uint8Array }>,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(sanitizeZipPath(file.name));
    const data = file.data;
    const checksum = crc32(data);
    const size = data.byteLength;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const localView = new DataView(localHeader.buffer);
    writeUint32LE(localView, 0, 0x04034b50);
    writeUint16LE(localView, 4, 20);
    writeUint16LE(localView, 6, 0x0800);
    writeUint16LE(localView, 8, 0);
    writeUint16LE(localView, 10, 0);
    writeUint16LE(localView, 12, 0x0021);
    writeUint32LE(localView, 14, checksum);
    writeUint32LE(localView, 18, size);
    writeUint32LE(localView, 22, size);
    writeUint16LE(localView, 26, nameBytes.byteLength);
    writeUint16LE(localView, 28, 0);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const centralView = new DataView(centralHeader.buffer);
    writeUint32LE(centralView, 0, 0x02014b50);
    writeUint16LE(centralView, 4, 20);
    writeUint16LE(centralView, 6, 20);
    writeUint16LE(centralView, 8, 0x0800);
    writeUint16LE(centralView, 10, 0);
    writeUint16LE(centralView, 12, 0);
    writeUint16LE(centralView, 14, 0x0021);
    writeUint32LE(centralView, 16, checksum);
    writeUint32LE(centralView, 20, size);
    writeUint32LE(centralView, 24, size);
    writeUint16LE(centralView, 28, nameBytes.byteLength);
    writeUint16LE(centralView, 30, 0);
    writeUint16LE(centralView, 32, 0);
    writeUint16LE(centralView, 34, 0);
    writeUint16LE(centralView, 36, 0);
    writeUint32LE(centralView, 38, 0);
    writeUint32LE(centralView, 42, localOffset);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    localOffset += localHeader.byteLength + size;
  }

  const centralDirOffset = localOffset;
  const centralDirSize = centralParts.reduce((sum, part) => sum + part.byteLength, 0);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  writeUint32LE(eocdView, 0, 0x06054b50);
  writeUint16LE(eocdView, 4, 0);
  writeUint16LE(eocdView, 6, 0);
  writeUint16LE(eocdView, 8, files.length);
  writeUint16LE(eocdView, 10, files.length);
  writeUint32LE(eocdView, 12, centralDirSize);
  writeUint32LE(eocdView, 16, centralDirOffset);
  writeUint16LE(eocdView, 20, 0);

  const totalSize = localOffset + centralDirSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  out.set(eocd, cursor);
  return out;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 410 | 429,
  code: string,
  message: string,
): Response {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function readOptionalJsonObj(
  c: Ctx,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  const raw = await c.req.text();
  if (!raw.trim()) {
    return { ok: true, value: {} };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

function parseContentSafe(rawJson: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed stored JSON and return empty object.
  }
  return {};
}

function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

function safeFileBase(title: string, id: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || id;
}

async function loadArtifactBundle(
  db: D1Database,
  orgId: string,
  roomId: string,
  artifactId: string,
): Promise<{
  artifact: RichArtifactRow;
  comments: ArtifactCommentRow[];
  reviews: ArtifactReviewRow[];
} | null> {
  const artifact = await db
    .prepare(
      `SELECT a.*, d.plain_text AS plain_text
       FROM w3_rich_artifacts a
       LEFT JOIN w3_collab_documents d ON d.id = a.doc_id AND d.org_id = a.org_id
       WHERE a.org_id = ? AND a.room_id = ? AND a.id = ?`,
    )
    .bind(orgId, roomId, artifactId)
    .first<RichArtifactRow>();
  if (!artifact) return null;

  const commentsRes = await db
    .prepare(
      `SELECT id, artifact_id, anchor_kind, anchor_ref, body, resolved, author_type, author_id, created_at, updated_at
       FROM w3_artifact_comments
       WHERE org_id = ? AND room_id = ? AND artifact_id = ?
       ORDER BY created_at ASC, rowid ASC
       LIMIT 200`,
    )
    .bind(orgId, roomId, artifactId)
    .all<ArtifactCommentRow>();

  const reviewsRes = await db
    .prepare(
      `SELECT id, version, action, from_status, to_status, reviewer_type, reviewer_id, note, created_at
       FROM w3_artifact_reviews
       WHERE org_id = ? AND room_id = ? AND artifact_id = ?
       ORDER BY created_at ASC, rowid ASC
       LIMIT 200`,
    )
    .bind(orgId, roomId, artifactId)
    .all<ArtifactReviewRow>();

  return {
    artifact,
    comments: commentsRes.results ?? [],
    reviews: reviewsRes.results ?? [],
  };
}

function buildExportResponse(
  format: string,
  bundle: {
    artifact: RichArtifactRow;
    comments: ArtifactCommentRow[];
    reviews: ArtifactReviewRow[];
  },
  sanitizePublic: boolean,
): Response | null {
  if (format !== "pdf" && format !== "md" && format !== "zip") {
    return null;
  }
  const { artifact, comments, reviews } = bundle;
  const parsedContent = redactDeep(parseContentSafe(artifact.content_json)) as Record<
    string,
    unknown
  >;
  const safeTitle = redactSecrets(artifact.title);
  const safeComments = comments.map((cmt) => ({
    anchor_kind: cmt.anchor_kind,
    anchor_ref: cmt.anchor_ref,
    body: redactSecrets(cmt.body),
    resolved: cmt.resolved === 1,
    author_type: cmt.author_type,
    created_at: cmt.created_at,
  }));
  const safeReviews = reviews.map((rev) => ({
    version: rev.version,
    action: rev.action,
    from_status: rev.from_status,
    to_status: rev.to_status,
    note: rev.note ? redactSecrets(rev.note) : null,
    created_at: rev.created_at,
  }));

  const mdText = buildArtifactMarkdown({
    id: artifact.id,
    kind: artifact.kind,
    title: safeTitle,
    review_status: artifact.review_status,
    version: artifact.current_version,
    updated_at: artifact.updated_at,
    content: parsedContent,
    plain_text: artifact.plain_text ? redactSecrets(artifact.plain_text) : null,
    linked_pr_url: artifact.linked_pr_url,
    mime_type: artifact.mime_type,
    byte_size: artifact.byte_size,
    sha256: artifact.sha256,
    comments: safeComments,
    reviews: safeReviews,
  });

  const bodyTextForPdf = formatArtifactBodyByKind({
    id: artifact.id,
    kind: artifact.kind,
    title: safeTitle,
    review_status: artifact.review_status,
    version: artifact.current_version,
    updated_at: artifact.updated_at,
    content: parsedContent,
    plain_text: artifact.plain_text ? redactSecrets(artifact.plain_text) : null,
    linked_pr_url: artifact.linked_pr_url,
    mime_type: artifact.mime_type,
    byte_size: artifact.byte_size,
    sha256: artifact.sha256,
  });

  const baseName = safeFileBase(safeTitle, artifact.id);

  if (format === "md") {
    return new Response(mdText, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${baseName}.md"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const pdfBytes = buildDeterministicPdf({
    title: safeTitle,
    kind: artifact.kind,
    status: artifact.review_status,
    version: artifact.current_version,
    bodyText: bodyTextForPdf,
    comments: safeComments.map((cmt) => ({ anchor_ref: cmt.anchor_ref, body: cmt.body })),
  });

  if (format === "pdf") {
    return new Response(pdfBytes, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="${baseName}.pdf"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  const metadata = sanitizePublic
    ? {
        id: artifact.id,
        kind: artifact.kind,
        title: safeTitle,
        review_status: artifact.review_status,
        current_version: artifact.current_version,
        linked_pr_url: artifact.linked_pr_url,
        mime_type: artifact.mime_type,
        byte_size: artifact.byte_size,
        sha256: artifact.sha256,
        updated_at: artifact.updated_at,
        comment_count: safeComments.length,
      }
    : {
        id: artifact.id,
        org_id: artifact.org_id,
        room_id: artifact.room_id,
        kind: artifact.kind,
        title: safeTitle,
        review_status: artifact.review_status,
        current_version: artifact.current_version,
        linked_pr_url: artifact.linked_pr_url,
        mime_type: artifact.mime_type,
        byte_size: artifact.byte_size,
        sha256: artifact.sha256,
        updated_at: artifact.updated_at,
        comment_count: safeComments.length,
        review_count: safeReviews.length,
      };

  const zipBytes = buildDeterministicZip([
    { name: "artifact.md", data: encoder.encode(mdText) },
    { name: "artifact.pdf", data: pdfBytes },
    { name: "metadata.json", data: encoder.encode(`${JSON.stringify(metadata, null, 2)}\n`) },
  ]);

  return new Response(zipBytes, {
    status: 200,
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${baseName}.zip"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function resolvePublicShare(c: Ctx): Promise<ExternalShareRow | Response> {
  const token = c.req.param("token");
  if (!SHARE_TOKEN_RE.test(token)) {
    return jsonErr(c, 404, "NOT_FOUND", "Share link was not found.");
  }

  const tokenHash = await sha256Hex(token);
  const share = await c.env.DB.prepare(`SELECT * FROM w3_external_shares WHERE token_hash = ?`)
    .bind(tokenHash)
    .first<ExternalShareRow>();

  if (!share) {
    return jsonErr(c, 404, "NOT_FOUND", "Share link was not found.");
  }
  if (share.revoked_at !== null) {
    return jsonErr(c, 410, "SHARE_REVOKED", "Share link has been revoked.");
  }
  const expiresMs = Date.parse(share.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return jsonErr(c, 410, "SHARE_EXPIRED", "Share link has expired.");
  }

  if (share.password_hash !== null) {
    const windowKey = `w3shr_${Math.floor(Date.now() / SHARE_PW_WINDOW_MS)}`;
    const scopeId = `share_pw:${share.id}`;
    const rateRow = await c.env.DB.prepare(
      `SELECT hits FROM rate_limit_events
       WHERE window_key = ? AND scope_type = 'token' AND scope_id = ?`,
    )
      .bind(windowKey, scopeId)
      .first<{ hits: number }>();

    if ((rateRow?.hits ?? 0) >= SHARE_PW_MAX_ATTEMPTS) {
      await c.env.DB.prepare(
        `UPDATE rate_limit_events SET blocked_hits = blocked_hits + 1, updated_at = ?
         WHERE window_key = ? AND scope_type = 'token' AND scope_id = ?`,
      )
        .bind(new Date().toISOString(), windowKey, scopeId)
        .run();
      c.header("retry-after", String(Math.ceil(SHARE_PW_WINDOW_MS / 1000)));
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Too many failed password attempts for this share link.",
      );
    }

    let suppliedPassword = c.req.header("x-share-password") ?? "";
    if (!suppliedPassword && c.req.method === "POST") {
      const parsedBody = await readOptionalJsonObj(c);
      if (parsedBody.ok && typeof parsedBody.value.password === "string") {
        suppliedPassword = parsedBody.value.password;
      }
    }
    if (!suppliedPassword) {
      return jsonErr(c, 401, "PASSWORD_REQUIRED", "Password is required to access this share.");
    }
    const candidateHash = await sha256Hex(`${share.password_salt ?? ""}:${suppliedPassword}`);
    if (!sameSecret(candidateHash, share.password_hash)) {
      await c.env.DB.prepare(
        `INSERT INTO rate_limit_events (window_key, scope_type, scope_id, hits, blocked_hits, updated_at)
         VALUES (?, 'token', ?, 1, 0, ?)
         ON CONFLICT(window_key, scope_type, scope_id) DO UPDATE SET
           hits = hits + 1,
           updated_at = excluded.updated_at`,
      )
        .bind(windowKey, scopeId, new Date().toISOString())
        .run();
      return jsonErr(c, 403, "INVALID_SHARE_PASSWORD", "Invalid share password.");
    }
  }

  return share;
}

/** Registers Wave W3 expiring external share links and deterministic PDF/MD/ZIP exporters. */
export function registerW3ShareExportRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W3_SHARE_EXPORT_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/shares", flag);
  app.use("/orgs/:orgId/rooms/:roomId/collab/shares/:shareId/revoke", flag);
  app.use("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/export", flag);
  app.use("/v1/shares/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/shares", async (c) => {
    const actor = await w2RoomAccess(c, "artifact.read");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human") {
      return jsonErr(c, 403, "FORBIDDEN", "Only human room members may create external shares.");
    }

    const artifactId = c.req.param("artifactId");
    if (!ARTIFACT_ID_RE.test(artifactId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const bodyResult = await readOptionalJsonObj(c);
    if (!bodyResult.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }
    const body = bodyResult.value;

    let ttlHours = DEFAULT_TTL_HOURS;
    if (body.ttl_hours !== undefined && body.ttl_hours !== null) {
      if (
        typeof body.ttl_hours !== "number" ||
        !Number.isFinite(body.ttl_hours) ||
        body.ttl_hours < MIN_TTL_HOURS ||
        body.ttl_hours > MAX_TTL_HOURS
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `ttl_hours must be between ${MIN_TTL_HOURS} and ${MAX_TTL_HOURS}.`,
        );
      }
      ttlHours = body.ttl_hours;
    }

    let allowExport = true;
    if (body.allow_export !== undefined && body.allow_export !== null) {
      if (typeof body.allow_export !== "boolean") {
        return jsonErr(c, 400, "INVALID_INPUT", "allow_export must be a boolean.");
      }
      allowExport = body.allow_export;
    }

    let passwordSalt: string | null = null;
    let passwordHash: string | null = null;
    if (body.password !== undefined && body.password !== null) {
      if (
        typeof body.password !== "string" ||
        body.password.length < MIN_PASSWORD_LEN ||
        body.password.length > MAX_PASSWORD_LEN
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `password must be a string between ${MIN_PASSWORD_LEN} and ${MAX_PASSWORD_LEN} characters.`,
        );
      }
      passwordSalt = randomHex(16);
      passwordHash = await sha256Hex(`${passwordSalt}:${body.password}`);
    }

    const artifact = await c.env.DB.prepare(
      `SELECT id FROM w3_rich_artifacts WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, artifactId)
      .first<{ id: string }>();
    if (!artifact) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const shareId = `shr_${randomHex(16)}`;
    const rawToken = `shr_${randomHex(16)}`;
    const tokenHash = await sha256Hex(rawToken);
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlHours * 3_600_000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w3_external_shares (
         id, org_id, room_id, artifact_id, token_hash,
         password_salt, password_hash, allow_export, expires_at,
         revoked_at, view_count, last_viewed_at, created_by_type, created_by_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?)`,
    )
      .bind(
        shareId,
        actor.orgId,
        actor.roomId,
        artifactId,
        tokenHash,
        passwordSalt,
        passwordHash,
        allowExport ? 1 : 0,
        expiresAt,
        actor.actorType,
        actor.actorId,
        createdAt,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "share.create", shareId);
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "data.export",
      action: "w3.share.create",
      targetType: "w3_external_share",
      targetId: shareId,
      metadata: {
        room_id: actor.roomId,
        artifact_id: artifactId,
        allow_export: allowExport,
        password_protected: passwordHash !== null,
        expires_at: expiresAt,
      },
    });

    return c.json(
      {
        share: {
          id: shareId,
          artifact_id: artifactId,
          expires_at: expiresAt,
          allow_export: allowExport,
          password_protected: passwordHash !== null,
        },
        share_url: `/v1/shares/${rawToken}`,
        share_token: rawToken,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/shares", async (c) => {
    const actor = await w2RoomAccess(c, "artifact.read");
    if (actor instanceof Response) return actor;

    const artifactId = c.req.param("artifactId");
    if (!ARTIFACT_ID_RE.test(artifactId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const artifact = await c.env.DB.prepare(
      `SELECT id FROM w3_rich_artifacts WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, artifactId)
      .first<{ id: string }>();
    if (!artifact) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const rows = await c.env.DB.prepare(
      `SELECT id, artifact_id, allow_export, expires_at, revoked_at,
              view_count, last_viewed_at, created_by_type, created_by_id, created_at,
              (password_hash IS NOT NULL) AS has_password
       FROM w3_external_shares
       WHERE org_id = ? AND room_id = ? AND artifact_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId, artifactId)
      .all<{
        id: string;
        artifact_id: string;
        allow_export: number;
        expires_at: string;
        revoked_at: string | null;
        view_count: number;
        last_viewed_at: string | null;
        created_by_type: string;
        created_by_id: string;
        created_at: string;
        has_password: number;
      }>();

    return c.json({
      shares: (rows.results ?? []).map((row) => ({
        id: row.id,
        artifact_id: row.artifact_id,
        allow_export: row.allow_export === 1,
        password_protected: row.has_password === 1,
        expires_at: row.expires_at,
        revoked_at: row.revoked_at,
        view_count: row.view_count,
        last_viewed_at: row.last_viewed_at,
        created_by_type: row.created_by_type,
        created_by_id: row.created_by_id,
        created_at: row.created_at,
      })),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/collab/shares/:shareId/revoke", async (c) => {
    const actor = await w2RoomAccess(c, "artifact.read");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human") {
      return jsonErr(c, 403, "FORBIDDEN", "Only human room members may revoke external shares.");
    }

    const shareId = c.req.param("shareId");
    if (!SHARE_ID_RE.test(shareId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Share was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, artifact_id, revoked_at FROM w3_external_shares
       WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, shareId)
      .first<{ id: string; artifact_id: string; revoked_at: string | null }>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Share was not found.");
    }

    const revokedAt = existing.revoked_at ?? new Date().toISOString();
    if (existing.revoked_at === null) {
      await c.env.DB.prepare(
        `UPDATE w3_external_shares SET revoked_at = ? WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(revokedAt, actor.orgId, actor.roomId, shareId)
        .run();

      await recordRoomActivity(c.env.DB, actor, "share.revoke", shareId);
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "data.export",
        action: "w3.share.revoke",
        targetType: "w3_external_share",
        targetId: shareId,
        metadata: { room_id: actor.roomId, artifact_id: existing.artifact_id },
      });
    }

    const shareRow = await c.env.DB.prepare(
      `SELECT id, artifact_id, allow_export, expires_at, revoked_at,
              view_count, last_viewed_at, created_by_type, created_by_id, created_at,
              (password_hash IS NOT NULL) AS has_password
       FROM w3_external_shares
       WHERE org_id = ? AND room_id = ? AND id = ?`,
    )
      .bind(actor.orgId, actor.roomId, shareId)
      .first<{
        id: string;
        artifact_id: string;
        allow_export: number;
        expires_at: string;
        revoked_at: string | null;
        view_count: number;
        last_viewed_at: string | null;
        created_by_type: string;
        created_by_id: string;
        created_at: string;
        has_password: number;
      }>();

    return c.json({
      ok: true,
      id: shareId,
      revoked_at: revokedAt,
      ...(shareRow
        ? {
            share: {
              id: shareRow.id,
              artifact_id: shareRow.artifact_id,
              allow_export: shareRow.allow_export === 1,
              password_protected: shareRow.has_password === 1,
              expires_at: shareRow.expires_at,
              revoked_at: shareRow.revoked_at,
              view_count: shareRow.view_count,
              last_viewed_at: shareRow.last_viewed_at,
              created_by_type: shareRow.created_by_type,
              created_by_id: shareRow.created_by_id,
              created_at: shareRow.created_at,
            },
          }
        : {}),
    });
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/export", async (c) => {
    const actor = await w2RoomAccess(c, "artifact.read");
    if (actor instanceof Response) return actor;

    const artifactId = c.req.param("artifactId");
    if (!ARTIFACT_ID_RE.test(artifactId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const format = (c.req.query("format") ?? "md").trim().toLowerCase();
    if (format !== "pdf" && format !== "md" && format !== "zip") {
      return jsonErr(c, 400, "INVALID_INPUT", "format must be one of pdf, md, zip.");
    }

    const bundle = await loadArtifactBundle(c.env.DB, actor.orgId, actor.roomId, artifactId);
    if (!bundle) {
      return jsonErr(c, 404, "NOT_FOUND", "Artifact was not found.");
    }

    const response = buildExportResponse(format, bundle, false);
    if (!response) {
      return jsonErr(c, 400, "INVALID_INPUT", "Unsupported export format.");
    }
    return response;
  });

  const handlePublicShareView = async (c: Ctx): Promise<Response> => {
    const share = await resolvePublicShare(c);
    if (share instanceof Response) return share;

    const bundle = await loadArtifactBundle(
      c.env.DB,
      share.org_id,
      share.room_id,
      share.artifact_id,
    );
    if (!bundle) {
      return jsonErr(c, 404, "NOT_FOUND", "Shared artifact was not found.");
    }

    const viewedAt = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE w3_external_shares
       SET view_count = view_count + 1, last_viewed_at = ?
       WHERE id = ?`,
    )
      .bind(viewedAt, share.id)
      .run();

    const { artifact, comments } = bundle;
    const safeTitle = redactSecrets(artifact.title);
    const sanitizedContent = redactDeep(parseContentSafe(artifact.content_json));

    return c.json({
      share: {
        id: share.id,
        expires_at: share.expires_at,
        allow_export: share.allow_export === 1,
        view_count: share.view_count + 1,
      },
      artifact: {
        id: artifact.id,
        kind: artifact.kind,
        title: safeTitle,
        review_status: artifact.review_status,
        current_version: artifact.current_version,
        content: sanitizedContent,
        linked_pr_url: artifact.linked_pr_url,
        mime_type: artifact.mime_type,
        byte_size: artifact.byte_size,
        sha256: artifact.sha256,
        updated_at: artifact.updated_at,
      },
      comments: comments.map((cmt) => ({
        id: cmt.id,
        anchor_kind: cmt.anchor_kind,
        anchor_ref: cmt.anchor_ref,
        body: redactSecrets(cmt.body),
        resolved: cmt.resolved === 1,
        author_type: cmt.author_type,
        created_at: cmt.created_at,
      })),
      expires_at: share.expires_at,
      allow_export: share.allow_export === 1,
    });
  };

  app.get("/v1/shares/:token", handlePublicShareView);
  app.post("/v1/shares/:token", handlePublicShareView);

  const handlePublicShareExport = async (c: Ctx): Promise<Response> => {
    const share = await resolvePublicShare(c);
    if (share instanceof Response) return share;

    if (share.allow_export !== 1) {
      return jsonErr(c, 403, "EXPORT_DISABLED", "Export is disabled for this share link.");
    }

    const format = (c.req.query("format") ?? "md").trim().toLowerCase();
    if (format !== "pdf" && format !== "md" && format !== "zip") {
      return jsonErr(c, 400, "INVALID_INPUT", "format must be one of pdf, md, zip.");
    }

    const bundle = await loadArtifactBundle(
      c.env.DB,
      share.org_id,
      share.room_id,
      share.artifact_id,
    );
    if (!bundle) {
      return jsonErr(c, 404, "NOT_FOUND", "Shared artifact was not found.");
    }

    await c.env.DB.prepare(`UPDATE w3_external_shares SET last_viewed_at = ? WHERE id = ?`)
      .bind(new Date().toISOString(), share.id)
      .run();

    const response = buildExportResponse(format, bundle, true);
    if (!response) {
      return jsonErr(c, 400, "INVALID_INPUT", "Unsupported export format.");
    }
    return response;
  };

  app.get("/v1/shares/:token/export", handlePublicShareExport);
  app.post("/v1/shares/:token/export", handlePublicShareExport);
}
