import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Clock,
  Copy,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  GitPullRequest,
  Image as ImageIcon,
  Info,
  Kanban,
  Layers,
  Link2,
  Lock,
  MessageCircle,
  MessageSquare,
  Palette,
  Plus,
  RotateCcw,
  Send,
  Share2,
  ShieldOff,
  Sparkles,
  Upload,
  User,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { agentPalette, agentPaletteDark, themes } from "../../../../packages/brand/src/tokens";
import { errorText } from "../api/kumiro";
import { apiHref } from "../api/origin";
import {
  addArtifactComment,
  createArtifactShare,
  createCollabDoc,
  createRichArtifact,
  createThread,
  downloadArtifactExport,
  downloadArtifactMedia,
  getCollabDoc,
  getRichArtifact,
  getThread,
  hasExplicitCursors,
  isFeatureDisabledError,
  listArtifactShares,
  listCollabDocs,
  listDocVersions,
  listRichArtifacts,
  listThreads,
  replyThread,
  resolveArtifactComment,
  restoreDocVersion,
  reviewRichArtifact,
  revokeShare,
  summarizeThread,
  syncCollabDoc,
  updateCollabCursor,
  uploadArtifactMedia,
  type ArtifactCommentAnchorKind,
  type ArtifactCommentRecord,
  type ArtifactExportFormat,
  type ArtifactReviewAction,
  type ArtifactReviewRecord,
  type ArtifactReviewStatus,
  type CollabDocRecord,
  type CollabVersionSnapshot,
  type ExternalShareRecord,
  type MessageThreadRecord,
  type RichArtifactKind,
  type RichArtifactRecord,
} from "../api/w3";
import { CrdtLiveStageIcon, GlassBoxThoughtIcon } from "../shared/kumiro-icons";
import { Badge, EmptyState, Modal, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

const COLLAB_CURSOR_PALETTE = [
  "var(--k-accent)",
  "var(--k-agent-claude)",
  "var(--k-agent-codex)",
  "var(--k-agent-gemini)",
  "var(--k-agent-kimi)",
  "var(--k-agent-custom)",
  "var(--k-cyan-text)",
] as const;

const CURSOR_HEX_TO_TOKEN = new Map<string, string>([
  [themes.light.accent.toUpperCase(), "var(--k-accent)"],
  [themes.dark.accent.toUpperCase(), "var(--k-accent)"],
  [themes.light.coralText.toUpperCase(), "var(--k-cyan-text)"],
  [themes.dark.coralText.toUpperCase(), "var(--k-cyan-text)"],
  [themes.light.violet.toUpperCase(), "var(--k-violet)"],
  [themes.dark.violet.toUpperCase(), "var(--k-violet)"],
  [themes.light.success.toUpperCase(), "var(--k-success)"],
  [themes.dark.success.toUpperCase(), "var(--k-success)"],
  [themes.light.warning.toUpperCase(), "var(--k-warning)"],
  [themes.dark.warning.toUpperCase(), "var(--k-warning)"],
  [themes.light.danger.toUpperCase(), "var(--k-danger)"],
  [themes.dark.danger.toUpperCase(), "var(--k-danger)"],
  [themes.light.info.toUpperCase(), "var(--k-info)"],
  [themes.dark.info.toUpperCase(), "var(--k-info)"],
  [agentPalette.claude.accent.toUpperCase(), "var(--k-agent-claude)"],
  [agentPaletteDark.claude.accent.toUpperCase(), "var(--k-agent-claude)"],
  [agentPalette.codex.accent.toUpperCase(), "var(--k-agent-codex)"],
  [agentPaletteDark.codex.accent.toUpperCase(), "var(--k-agent-codex)"],
  [agentPalette.gemini.accent.toUpperCase(), "var(--k-agent-gemini)"],
  [agentPaletteDark.gemini.accent.toUpperCase(), "var(--k-agent-gemini)"],
  [agentPalette.cursor.accent.toUpperCase(), "var(--k-agent-cursor)"],
  [agentPaletteDark.cursor.accent.toUpperCase(), "var(--k-agent-cursor)"],
  [agentPalette.grok.accent.toUpperCase(), "var(--k-agent-grok)"],
  [agentPaletteDark.grok.accent.toUpperCase(), "var(--k-agent-grok)"],
  [agentPalette.kimi.accent.toUpperCase(), "var(--k-agent-kimi)"],
  [agentPaletteDark.kimi.accent.toUpperCase(), "var(--k-agent-kimi)"],
  [agentPalette.custom.accent.toUpperCase(), "var(--k-agent-custom)"],
  [agentPaletteDark.custom.accent.toUpperCase(), "var(--k-agent-custom)"],
]);

function resolveCollabCursorColor(
  cursor: { actor_type: string; actor_id: string; display_name: string; color: string },
  index: number,
): string {
  const normalized = cursor.color.trim().toUpperCase();
  const mappedToken = CURSOR_HEX_TO_TOKEN.get(normalized);
  if (mappedToken) {
    return mappedToken;
  }
  const haystack = `${cursor.display_name} ${cursor.actor_id}`.toLowerCase();
  if (haystack.includes("claude")) return "var(--k-agent-claude)";
  if (haystack.includes("codex") || haystack.includes("openai")) return "var(--k-agent-codex)";
  if (haystack.includes("gemini")) return "var(--k-agent-gemini)";
  if (haystack.includes("cursor")) return "var(--k-agent-cursor)";
  if (haystack.includes("grok")) return "var(--k-agent-grok)";
  if (haystack.includes("kimi")) return "var(--k-agent-kimi)";
  return COLLAB_CURSOR_PALETTE[index % COLLAB_CURSOR_PALETTE.length] ?? "var(--k-accent)";
}

export type W3TabId = "doc" | "artifacts" | "threads" | "share";

const TAB_OPTIONS: ReadonlyArray<{ id: W3TabId; label: string }> = [
  { id: "doc", label: "Live Doc (CRDT)" },
  { id: "artifacts", label: "Rich Artifacts" },
  { id: "threads", label: "Threads" },
  { id: "share", label: "Share & Export" },
];

const ARTIFACT_KINDS: ReadonlyArray<{ id: RichArtifactKind; label: string }> = [
  { id: "doc", label: "Document" },
  { id: "board", label: "Board" },
  { id: "code", label: "Code Diff" },
  { id: "canvas", label: "Canvas" },
  { id: "media", label: "Media" },
  { id: "sheet", label: "Sheet" },
];

const REVIEW_STEPS: ReadonlyArray<{ status: ArtifactReviewStatus; label: string }> = [
  { status: "draft", label: "Draft" },
  { status: "in_review", label: "In Review" },
  { status: "approved", label: "Approved" },
  { status: "published", label: "Published" },
];

function FeatureDisabledBanner({ moduleLabel }: { moduleLabel: string }) {
  return (
    <div
      role="status"
      className="flex items-start gap-3 rounded-2xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-4 py-3.5 text-[13.5px] text-[var(--k-text-secondary)]"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--k-text-muted)]" aria-hidden="true" />
      <div className="min-w-0">
        <div className="font-medium text-[var(--k-text)]">{moduleLabel}</div>
        <p className="mt-0.5 mb-0 text-[13px] text-[var(--k-text-muted)]">
          This W3 collaboration module is disabled by workspace feature flags.
        </p>
      </div>
    </div>
  );
}

function safeGithubUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "https:") return parsed.href;
  } catch {
    return null;
  }
  return null;
}

function reviewTone(
  status: ArtifactReviewStatus,
): "neutral" | "accent" | "violet" | "success" | "warning" {
  switch (status) {
    case "in_review":
      return "violet";
    case "changes_requested":
      return "warning";
    case "approved":
      return "accent";
    case "published":
      return "success";
    default:
      return "neutral";
  }
}

function reviewLabel(status: ArtifactReviewStatus): string {
  switch (status) {
    case "draft":
      return "Draft";
    case "in_review":
      return "In Review";
    case "changes_requested":
      return "Changes Requested";
    case "approved":
      return "Approved";
    case "published":
      return "Published";
  }
}

function canPerformReviewAction(
  status: ArtifactReviewStatus,
  action: ArtifactReviewAction,
): boolean {
  switch (action) {
    case "submit_review":
      return status === "draft" || status === "changes_requested";
    case "request_changes":
      return status === "in_review";
    case "approve":
      return status === "in_review";
    case "publish":
      return status === "approved";
  }
}

function resolveShareUrl(sharePath: string): string {
  const href = apiHref(sharePath);
  const baseOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "http://localhost";
  try {
    return new URL(href, baseOrigin).href;
  } catch {
    return href;
  }
}

function isShareExpired(shr: ExternalShareRecord): boolean {
  return (
    !shr.revoked_at &&
    Number.isFinite(Date.parse(shr.expires_at)) &&
    Date.parse(shr.expires_at) <= Date.now()
  );
}

function kindIcon(kind: RichArtifactKind) {
  switch (kind) {
    case "doc":
      return FileText;
    case "board":
      return Kanban;
    case "code":
      return FileCode2;
    case "canvas":
      return Palette;
    case "media":
      return ImageIcon;
    case "sheet":
      return FileSpreadsheet;
  }
}

function defaultContentForKind(
  kind: RichArtifactKind,
  bodyText: string,
  filePath: string,
  mimeType: string,
): Record<string, unknown> {
  const trimmed = bodyText.trim();
  if (kind === "doc") {
    return { markdown: trimmed || "# Collaborative Spec\n\nReady for team review." };
  }
  if (kind === "code") {
    return {
      file_path: filePath.trim() || "apps/web/src/console/W3CollabPage.tsx",
      diff: trimmed || "@@ -1,2 +1,3 @@\n+export const collabReady = true;",
    };
  }
  if (kind === "media") {
    return {
      filename: filePath.trim() || "architecture-preview.png",
      caption: trimmed || "Uploaded room media asset.",
      mime_type: mimeType.trim() || "image/png",
    };
  }
  if (trimmed) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fallback to structured default below
    }
  }
  if (kind === "board") {
    return {
      columns: [
        { id: "todo", title: "To Do", cards: [{ id: "c1", title: trimmed || "Draft spec" }] },
        { id: "doing", title: "In Progress", cards: [] },
        { id: "done", title: "Done", cards: [] },
      ],
    };
  }
  if (kind === "canvas") {
    return {
      nodes: [
        { id: "n1", type: "rect", label: trimmed || "RoomDO CRDT" },
        { id: "n2", type: "note", label: "Review Gate" },
      ],
      edges: [{ from: "n1", to: "n2", label: "publishes" }],
    };
  }
  return {
    cells: {
      A1: "Item",
      B1: "Cost",
      A2: "CRDT Sync",
      B2: 120,
      A3: "Export PDF",
      B3: 80,
      A4: "Total",
      B4: "=SUM(B2:B3)",
    },
  };
}

function parseCellCoord(ref: string): { col: number; row: number } | null {
  const match = /^([A-Z]+)(\d+)$/.exec(ref.trim().toUpperCase());
  const colPart = match?.[1];
  const rowPart = match?.[2];
  if (!colPart || !rowPart) return null;
  let col = 0;
  for (const ch of colPart) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { col: col - 1, row: Number.parseInt(rowPart, 10) - 1 };
}

function colName(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const MAX_UI_SHEET_RANGE_CELLS = 500;
const MAX_UI_SHEET_EVAL_STEPS = 2_000;
const SHEET_ERROR_CODES = new Set(["#CYCLE!", "#ERROR!", "#DIV/0!", "#VALUE!"]);
const SUPPORTED_SHEET_FUNCTIONS = new Set(["SUM", "AVG", "AVERAGE", "MIN", "MAX", "COUNT"]);

function isSheetErrorCode(value: string): boolean {
  return SHEET_ERROR_CODES.has(value);
}

function formatSheetNumber(n: number): string {
  if (!Number.isFinite(n)) return "#ERROR!";
  if (Object.is(n, -0) || n === 0) return "0";
  if (Number.isInteger(n)) return String(n);
  if (Math.abs(n) >= 1e-9 && Math.abs(n) < 1e15) {
    return String(Number(n.toFixed(10)));
  }
  return String(n);
}

type SheetLexeme =
  | { type: "number"; value: number }
  | { type: "op"; value: "+" | "-" | "*" | "/" }
  | { type: "lparen" | "rparen" | "comma" | "colon" }
  | { type: "cell"; value: string }
  | { type: "ident"; value: string };

type SheetEvalResult = { ok: true; value: number } | { ok: false; error: string };

function tokenizeSheetFormula(expr: string): SheetLexeme[] | null {
  const tokens: SheetLexeme[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }
    if (ch === ",") {
      tokens.push({ type: "comma" });
      i += 1;
      continue;
    }
    if (ch === ":") {
      tokens.push({ type: "colon" });
      i += 1;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }
    const rest = expr.slice(i);
    const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(rest);
    if (numMatch) {
      const parsed = Number(numMatch[0]);
      if (!Number.isFinite(parsed)) return null;
      tokens.push({ type: "number", value: parsed });
      i += numMatch[0].length;
      continue;
    }
    const cellMatch = /^\$?([A-Za-z]+)\$?(\d+)(?![A-Za-z0-9_(])/.exec(rest);
    if (cellMatch && cellMatch[1] && cellMatch[2]) {
      tokens.push({ type: "cell", value: `${cellMatch[1].toUpperCase()}${cellMatch[2]}` });
      i += cellMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (identMatch) {
      tokens.push({ type: "ident", value: identMatch[0].toUpperCase() });
      i += identMatch[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

function expandRangeValues(
  startRef: string,
  endRef: string,
  cells: Record<string, unknown>,
  visited: Set<string>,
  memo: Map<string, string>,
  evalState: { steps: number },
): { ok: true; values: number[] } | { ok: false; error: string } {
  const start = parseCellCoord(startRef);
  const end = parseCellCoord(endRef);
  if (!start || !end) return { ok: false, error: "#ERROR!" };
  const rowSpan = Math.abs(end.row - start.row) + 1;
  const colSpan = Math.abs(end.col - start.col) + 1;
  if (rowSpan * colSpan > MAX_UI_SHEET_RANGE_CELLS) {
    return { ok: false, error: "#ERROR!" };
  }
  const nums: number[] = [];
  for (let r = Math.min(start.row, end.row); r <= Math.max(start.row, end.row); r++) {
    for (let c = Math.min(start.col, end.col); c <= Math.max(start.col, end.col); c++) {
      const key = `${colName(c)}${r + 1}`;
      const evaluated = evaluateSheetCell(key, cells, visited, memo, evalState);
      if (isSheetErrorCode(evaluated)) {
        return { ok: false, error: evaluated };
      }
      if (evaluated === "") continue;
      const val = Number(evaluated);
      if (Number.isFinite(val)) {
        nums.push(val);
      }
    }
  }
  return { ok: true, values: nums };
}

export function evaluateSheetCell(
  cellKey: string,
  cells: Record<string, unknown>,
  visited = new Set<string>(),
  memo = new Map<string, string>(),
  evalState: { steps: number } = { steps: 0 },
): string {
  const normalizedKey = cellKey.trim().toUpperCase();
  if (visited.has(normalizedKey)) return "#CYCLE!";
  const cached = memo.get(normalizedKey);
  if (cached !== undefined) return cached;

  evalState.steps += 1;
  if (evalState.steps > MAX_UI_SHEET_EVAL_STEPS) return "#ERROR!";

  const raw = cells[normalizedKey] ?? cells[cellKey];
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? formatSheetNumber(raw) : "#ERROR!";
  }
  const text = String(raw).trim();
  if (!text.startsWith("=")) return text;

  const expr = text.slice(1).trim();
  if (!expr) {
    memo.set(normalizedKey, "#ERROR!");
    return "#ERROR!";
  }

  const tokens = tokenizeSheetFormula(expr);
  if (!tokens || tokens.length === 0) {
    memo.set(normalizedKey, "#ERROR!");
    return "#ERROR!";
  }

  const nextVisited = new Set(visited);
  nextVisited.add(normalizedKey);

  let pos = 0;
  const peek = (offset = 0): SheetLexeme | undefined => tokens[pos + offset];
  const consume = (): SheetLexeme => {
    const tok = tokens[pos]!;
    pos += 1;
    return tok;
  };

  const parseExpression = (): SheetEvalResult => {
    let left = parseTerm();
    if (!left.ok) return left;
    while (true) {
      const next = peek();
      if (next?.type !== "op" || (next.value !== "+" && next.value !== "-")) break;
      const op = next.value;
      consume();
      const right = parseTerm();
      if (!right.ok) return right;
      left = {
        ok: true,
        value: op === "+" ? left.value + right.value : left.value - right.value,
      };
    }
    return left;
  };

  const parseTerm = (): SheetEvalResult => {
    let left = parseUnary();
    if (!left.ok) return left;
    while (true) {
      const next = peek();
      if (next?.type !== "op" || (next.value !== "*" && next.value !== "/")) break;
      const op = next.value;
      consume();
      const right = parseUnary();
      if (!right.ok) return right;
      if (op === "/") {
        if (right.value === 0) return { ok: false, error: "#DIV/0!" };
        left = { ok: true, value: left.value / right.value };
      } else {
        left = { ok: true, value: left.value * right.value };
      }
    }
    return left;
  };

  const parseUnary = (): SheetEvalResult => {
    const next = peek();
    if (next?.type === "op" && (next.value === "-" || next.value === "+")) {
      consume();
      const operand = parseUnary();
      if (!operand.ok) return operand;
      return { ok: true, value: next.value === "-" ? -operand.value : operand.value };
    }
    return parsePrimary();
  };

  const parseFunctionCall = (fnName: string): SheetEvalResult => {
    consume(); // consume "("
    if (!SUPPORTED_SHEET_FUNCTIONS.has(fnName)) {
      return { ok: false, error: "#ERROR!" };
    }
    if (peek()?.type === "rparen") {
      return { ok: false, error: "#ERROR!" };
    }

    const values: number[] = [];
    while (true) {
      const first = peek();
      const second = peek(1);
      if (first?.type === "cell" && second?.type === "colon") {
        const startLexeme = consume() as { type: "cell"; value: string };
        consume(); // ":"
        const endLexeme = peek();
        if (endLexeme?.type !== "cell") {
          return { ok: false, error: "#ERROR!" };
        }
        consume();
        const afterRange = peek();
        if (afterRange?.type !== "comma" && afterRange?.type !== "rparen") {
          return { ok: false, error: "#ERROR!" };
        }
        const rangeRes = expandRangeValues(
          startLexeme.value,
          endLexeme.value,
          cells,
          nextVisited,
          memo,
          evalState,
        );
        if (!rangeRes.ok) return rangeRes;
        values.push(...rangeRes.values);
      } else if (
        first?.type === "cell" &&
        (second?.type === "comma" || second?.type === "rparen")
      ) {
        const cellTok = consume() as { type: "cell"; value: string };
        if (!parseCellCoord(cellTok.value)) {
          return { ok: false, error: "#ERROR!" };
        }
        const evaluated = evaluateSheetCell(cellTok.value, cells, nextVisited, memo, evalState);
        if (isSheetErrorCode(evaluated)) {
          return { ok: false, error: evaluated };
        }
        if (evaluated !== "") {
          const num = Number(evaluated);
          if (Number.isFinite(num)) {
            values.push(num);
          }
        }
      } else {
        const argRes = parseExpression();
        if (!argRes.ok) return argRes;
        values.push(argRes.value);
      }

      if (peek()?.type === "comma") {
        consume();
        if (peek()?.type === "rparen" || !peek()) {
          return { ok: false, error: "#ERROR!" };
        }
        continue;
      }
      break;
    }

    if (peek()?.type !== "rparen") {
      return { ok: false, error: "#ERROR!" };
    }
    consume();

    switch (fnName) {
      case "COUNT":
        return { ok: true, value: values.length };
      case "SUM":
        return { ok: true, value: values.reduce((a, b) => a + b, 0) };
      case "AVG":
      case "AVERAGE":
        if (values.length === 0) return { ok: false, error: "#DIV/0!" };
        return { ok: true, value: values.reduce((a, b) => a + b, 0) / values.length };
      case "MIN":
        return { ok: true, value: values.length === 0 ? 0 : Math.min(...values) };
      case "MAX":
        return { ok: true, value: values.length === 0 ? 0 : Math.max(...values) };
      default:
        return { ok: false, error: "#ERROR!" };
    }
  };

  const parsePrimary = (): SheetEvalResult => {
    const tok = peek();
    if (!tok) return { ok: false, error: "#ERROR!" };

    if (tok.type === "number") {
      consume();
      return { ok: true, value: tok.value };
    }

    if (tok.type === "lparen") {
      consume();
      const inner = parseExpression();
      if (!inner.ok) return inner;
      if (peek()?.type !== "rparen") {
        return { ok: false, error: "#ERROR!" };
      }
      consume();
      return inner;
    }

    if ((tok.type === "ident" || tok.type === "cell") && peek(1)?.type === "lparen") {
      consume();
      return parseFunctionCall(tok.value);
    }

    if (tok.type === "cell") {
      consume();
      if (!parseCellCoord(tok.value)) {
        return { ok: false, error: "#ERROR!" };
      }
      const evaluated = evaluateSheetCell(tok.value, cells, nextVisited, memo, evalState);
      if (isSheetErrorCode(evaluated)) {
        return { ok: false, error: evaluated };
      }
      if (evaluated === "") {
        return { ok: true, value: 0 };
      }
      const num = Number(evaluated);
      if (!Number.isFinite(num)) {
        return { ok: false, error: "#VALUE!" };
      }
      return { ok: true, value: num };
    }

    return { ok: false, error: "#ERROR!" };
  };

  const result = parseExpression();
  const out = !result.ok
    ? result.error
    : pos !== tokens.length
      ? "#ERROR!"
      : formatSheetNumber(result.value);

  memo.set(normalizedKey, out);
  return out;
}

function RichArtifactPreview({
  artifact,
  linkedDocPlainText,
  showFormulas,
  onToggleFormulas,
  uploadingMedia = false,
  onUploadMedia,
  onDownloadMedia,
}: {
  artifact: RichArtifactRecord;
  linkedDocPlainText?: string | null;
  showFormulas: boolean;
  onToggleFormulas: () => void;
  uploadingMedia?: boolean;
  onUploadMedia?: (file: File) => void | Promise<void>;
  onDownloadMedia?: () => void | Promise<void>;
}) {
  const content = artifact.content ?? {};

  if (artifact.kind === "doc") {
    const markdown =
      typeof artifact.collab_plain_text === "string"
        ? artifact.collab_plain_text
        : typeof content.collab_plain_text === "string"
          ? content.collab_plain_text
          : typeof content.plain_text === "string"
            ? content.plain_text
            : typeof content.markdown === "string"
              ? content.markdown
              : typeof content.body === "string"
                ? content.body
                : typeof linkedDocPlainText === "string"
                  ? linkedDocPlainText
                  : JSON.stringify(content, null, 2);
    return (
      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
          <span>Markdown Document</span>
          {artifact.doc_id && <span>CRDT: {artifact.doc_id}</span>}
        </div>
        <pre className="m-0 max-h-64 overflow-auto font-sans text-[13px] leading-relaxed whitespace-pre-wrap text-[var(--k-text-secondary)]">
          {markdown}
        </pre>
      </div>
    );
  }

  if (artifact.kind === "board") {
    const columns = Array.isArray(content.columns)
      ? (content.columns as Array<Record<string, unknown>>)
      : [];
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {columns.length === 0 ? (
          <div className="col-span-full text-[13px] text-[var(--k-text-muted)]">
            No board columns defined.
          </div>
        ) : (
          columns.map((col, idx) => {
            const cards = Array.isArray(col.cards)
              ? (col.cards as Array<Record<string, unknown>>)
              : [];
            return (
              <div
                key={String(col.id ?? idx)}
                className="min-w-0 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="truncate text-[12.5px] font-semibold text-[var(--k-text)]">
                    {String(col.title ?? `Column ${idx + 1}`)}
                  </span>
                  <Badge tone="neutral">{cards.length}</Badge>
                </div>
                <div className="space-y-1.5">
                  {cards.map((card, cIdx) => (
                    <div
                      key={String(card.id ?? cIdx)}
                      className="rounded-lg border border-[var(--k-border)] bg-[var(--k-surface)] px-2.5 py-2 text-[12.5px] text-[var(--k-text-secondary)]"
                    >
                      {String(card.title ?? card.label ?? "Card")}
                    </div>
                  ))}
                </div>
              </div>
            );
          })
        )}
      </div>
    );
  }

  if (artifact.kind === "code") {
    const filePath = typeof content.file_path === "string" ? content.file_path : "diff.patch";
    const diff = typeof content.diff === "string" ? content.diff : "";
    const prHref = safeGithubUrl(artifact.linked_pr_url);
    return (
      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-2">
          <span className="min-w-0 truncate font-mono text-[12px] text-[var(--k-text)]">
            {filePath}
          </span>
          {prHref && (
            <a
              href={prHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-accent)] hover:opacity-90"
            >
              <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
              View Pull Request
            </a>
          )}
        </div>
        <div className="max-w-full overflow-x-auto rounded-xl border border-[var(--k-border)] bg-[var(--k-bg)] p-3">
          <pre className="m-0 font-mono text-[12px] leading-5">
            {diff.split("\n").map((line, i) => {
              const cls = line.startsWith("+")
                ? "text-[var(--k-success)]"
                : line.startsWith("-")
                  ? "text-[var(--k-danger)]"
                  : line.startsWith("@@")
                    ? "text-[var(--k-violet)]"
                    : "text-[var(--k-text-secondary)]";
              return (
                <div key={i} className={cls}>
                  {line || " "}
                </div>
              );
            })}
          </pre>
        </div>
      </div>
    );
  }

  if (artifact.kind === "canvas") {
    const nodes = Array.isArray(content.nodes)
      ? (content.nodes as Array<Record<string, unknown>>)
      : [];
    const edges = Array.isArray(content.edges)
      ? (content.edges as Array<Record<string, unknown>>)
      : [];
    return (
      <div className="space-y-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
            Spatial Canvas ({nodes.length} nodes · {edges.length} connectors)
          </span>
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {nodes.map((n, idx) => (
            <div
              key={String(n.id ?? idx)}
              className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] text-[var(--k-accent)]">
                  {String(n.type ?? "node")}
                </span>
                <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                  {String(n.id ?? `n${idx + 1}`)}
                </span>
              </div>
              <div className="mt-1 text-[13px] font-medium text-[var(--k-text)]">
                {String(n.label ?? n.text ?? "Untitled node")}
              </div>
            </div>
          ))}
        </div>
        {edges.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {edges.map((e, i) => (
              <Badge key={i} tone="violet">
                {String(e.from ?? "")} → {String(e.to ?? "")}
                {e.label ? ` (${String(e.label)})` : ""}
              </Badge>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (artifact.kind === "media") {
    const mime = artifact.mime_type ?? String(content.mime_type ?? "application/octet-stream");
    const filename = String(content.filename ?? artifact.title);
    const caption = typeof content.caption === "string" ? content.caption : "";
    const hasUploadedBinary = Boolean(artifact.r2_key) || artifact.byte_size !== null;
    return (
      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ImageIcon className="h-4 w-4 shrink-0 text-[var(--k-accent)]" aria-hidden="true" />
            <span className="truncate text-[13.5px] font-medium text-[var(--k-text)]">
              {filename}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Badge tone="neutral">{mime}</Badge>
            {hasUploadedBinary && onDownloadMedia && (
              <button
                type="button"
                onClick={() => void onDownloadMedia()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
              >
                <Download className="h-3 w-3 text-[var(--k-accent)]" aria-hidden="true" />
                Download Media
              </button>
            )}
          </div>
        </div>
        {caption && (
          <p className="mt-2 mb-0 text-[12.5px] text-[var(--k-text-secondary)]">{caption}</p>
        )}
        <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px] text-[var(--k-text-muted)]">
          {artifact.byte_size !== null && <span>{artifact.byte_size} bytes</span>}
          {artifact.sha256 && <span>sha256: {artifact.sha256.slice(0, 12)}…</span>}
          {artifact.r2_key && <span className="truncate">r2: {artifact.r2_key}</span>}
        </div>
        {artifact.review_status !== "published" && onUploadMedia && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--k-border)] pt-3">
            <label
              htmlFor="w3-media-upload"
              className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
            >
              <Upload className="h-3.5 w-3.5 text-[var(--k-accent)]" aria-hidden="true" />
              <span>{uploadingMedia ? "Uploading binary…" : "Upload Media Binary"}</span>
            </label>
            <input
              id="w3-media-upload"
              type="file"
              aria-label="Upload media binary"
              disabled={uploadingMedia}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  void onUploadMedia(file);
                  e.target.value = "";
                }
              }}
              className="max-w-full text-[12px] text-[var(--k-text-secondary)] file:mr-2.5 file:rounded-lg file:border file:border-[var(--k-border-strong)] file:bg-[var(--k-surface)] file:px-2.5 file:py-1 file:font-mono file:text-[11px] file:font-medium file:text-[var(--k-text)]"
            />
          </div>
        )}
      </div>
    );
  }

  // Sheet kind
  const cells =
    content.cells && typeof content.cells === "object" && !Array.isArray(content.cells)
      ? (content.cells as Record<string, unknown>)
      : {};
  const computedCells =
    artifact.computed_cells &&
    typeof artifact.computed_cells === "object" &&
    !Array.isArray(artifact.computed_cells)
      ? artifact.computed_cells
      : content.computed_cells &&
          typeof content.computed_cells === "object" &&
          !Array.isArray(content.computed_cells)
        ? (content.computed_cells as Record<string, unknown>)
        : null;
  let maxCol = 1;
  let maxRow = 3;
  for (const key of Object.keys(cells)) {
    const coord = parseCellCoord(key);
    if (coord) {
      maxCol = Math.max(maxCol, coord.col);
      maxRow = Math.max(maxRow, coord.row);
    }
  }
  const cols = Array.from({ length: Math.min(maxCol + 1, 8) }, (_, i) => colName(i));
  const rows = Array.from({ length: Math.min(maxRow + 1, 16) }, (_, i) => i + 1);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
          Spreadsheet Grid ({Object.keys(cells).length} cells)
        </span>
        <button
          type="button"
          onClick={onToggleFormulas}
          className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
        >
          {showFormulas ? "Show Computed Values" : "Show Formulas"}
        </button>
      </div>
      <div className="max-w-full overflow-x-auto rounded-xl border border-[var(--k-border)]">
        <table className="w-full border-collapse text-left font-mono text-[12px]">
          <thead>
            <tr className="border-b border-[var(--k-border)] bg-[var(--k-bg-elevated)] text-[var(--k-text-muted)]">
              <th className="w-10 border-r border-[var(--k-border)] px-2 py-1.5">#</th>
              {cols.map((c) => (
                <th key={c} className="border-r border-[var(--k-border)] px-3 py-1.5">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r} className="border-b border-[var(--k-border)] last:border-b-0">
                <td className="border-r border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-2 py-1.5 text-[var(--k-text-muted)]">
                  {r}
                </td>
                {cols.map((c) => {
                  const key = `${c}${r}`;
                  const rawVal = cells[key];
                  const serverComputed = computedCells?.[key];
                  const display = showFormulas
                    ? rawVal === undefined
                      ? ""
                      : String(rawVal)
                    : serverComputed !== undefined && serverComputed !== null
                      ? String(serverComputed)
                      : evaluateSheetCell(key, cells);
                  const isFormula = typeof rawVal === "string" && rawVal.startsWith("=");
                  return (
                    <td
                      key={key}
                      className={`border-r border-[var(--k-border)] px-3 py-1.5 ${
                        isFormula ? "font-semibold text-[var(--k-accent)]" : "text-[var(--k-text)]"
                      }`}
                    >
                      {display}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function W3CollabPage({ initialTab = "doc" }: { initialTab?: W3TabId }) {
  const { orgId, rooms, user } = useConsole();
  const { pushToast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();

  const tabFromParam = searchParams.get("tab");
  const resolvedInitialTab: W3TabId =
    tabFromParam === "doc" ||
    tabFromParam === "artifacts" ||
    tabFromParam === "threads" ||
    tabFromParam === "share"
      ? tabFromParam
      : initialTab;

  const [activeTab, setActiveTab] = useState<W3TabId>(resolvedInitialTab);
  const [selectedRoomId, setSelectedRoomId] = useState<string>(rooms[0]?.id ?? "");

  // Module 1: Live Doc (CRDT)
  const [docsLoading, setDocsLoading] = useState(true);
  const [docsDisabled, setDocsDisabled] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [docs, setDocs] = useState<CollabDocRecord[]>([]);
  const [activeDoc, setActiveDoc] = useState<CollabDocRecord | null>(null);
  const [editorText, setEditorText] = useState("");
  const [versions, setVersions] = useState<CollabVersionSnapshot[]>([]);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocInitial, setNewDocInitial] = useState("");
  const [creatingDoc, setCreatingDoc] = useState(false);
  const [createDocOpen, setCreateDocOpen] = useState(false);
  const [syncingDoc, setSyncingDoc] = useState(false);
  const [restoringVer, setRestoringVer] = useState<number | null>(null);

  // Module 2: Rich Artifacts & Review
  const [artLoading, setArtLoading] = useState(false);
  const [artDisabled, setArtDisabled] = useState(false);
  const [artError, setArtError] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<RichArtifactRecord[]>([]);
  const [kindFilter, setKindFilter] = useState<RichArtifactKind | "all">("all");
  const [activeArtifact, setActiveArtifact] = useState<RichArtifactRecord | null>(null);
  const [reviews, setReviews] = useState<ArtifactReviewRecord[]>([]);
  const [comments, setComments] = useState<ArtifactCommentRecord[]>([]);
  const [showFormulas, setShowFormulas] = useState(false);

  const [newArtKind, setNewArtKind] = useState<RichArtifactKind>("doc");
  const [newArtTitle, setNewArtTitle] = useState("");
  const [newArtBody, setNewArtBody] = useState("");
  const [newArtPath, setNewArtPath] = useState("");
  const [newArtPrUrl, setNewArtPrUrl] = useState("");
  const [newArtMime, setNewArtMime] = useState("image/png");
  const [creatingArt, setCreatingArt] = useState(false);
  const [createArtOpen, setCreateArtOpen] = useState(false);
  const [uploadingMedia, setUploadingMedia] = useState(false);

  const [reviewNote, setReviewNote] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [commentKind, setCommentKind] = useState<ArtifactCommentAnchorKind>("line");
  const [commentRef, setCommentRef] = useState("L1");
  const [commentBody, setCommentBody] = useState("");
  const [addingComment, setAddingComment] = useState(false);

  // Module 3: Threads
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsDisabled, setThreadsDisabled] = useState(false);
  const [threadsError, setThreadsError] = useState<string | null>(null);
  const [threads, setThreads] = useState<MessageThreadRecord[]>([]);
  const [activeThread, setActiveThread] = useState<MessageThreadRecord | null>(null);
  const [newThreadTitle, setNewThreadTitle] = useState("");
  const [newThreadTaskId, setNewThreadTaskId] = useState("");
  const [newThreadMsg, setNewThreadMsg] = useState("");
  const [creatingThread, setCreatingThread] = useState(false);
  const [createThreadOpen, setCreateThreadOpen] = useState(false);
  const [replyBody, setReplyBody] = useState("");
  const [replyTaskId, setReplyTaskId] = useState("");
  const [replying, setReplying] = useState(false);
  const [summarizing, setSummarizing] = useState(false);

  // Module 4: Share & Export
  const [shareLoading, setShareLoading] = useState(false);
  const [shareDisabled, setShareDisabled] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareArtifactId, setShareArtifactId] = useState<string>("");
  const [shareArtifactRoomId, setShareArtifactRoomId] = useState<string>("");
  const [shares, setShares] = useState<ExternalShareRecord[]>([]);
  const [shareTtl, setShareTtl] = useState("86400");
  const [sharePassword, setSharePassword] = useState("");
  const [shareAllowExport, setShareAllowExport] = useState(true);
  const [creatingShare, setCreatingShare] = useState(false);
  const [latestCreatedShare, setLatestCreatedShare] = useState<ExternalShareRecord | null>(null);

  const roomLoadSeqRef = useRef(0);
  const prevRoomIdRef = useRef(selectedRoomId);

  const resetRoomScopedState = useCallback(() => {
    setShareArtifactId("");
    setShareArtifactRoomId("");
    setLatestCreatedShare(null);
    setShares([]);
    setDocs([]);
    setActiveDoc(null);
    setEditorText("");
    setVersions([]);
    setArtifacts([]);
    setActiveArtifact(null);
    setReviews([]);
    setComments([]);
    setThreads([]);
    setActiveThread(null);
    setDocsError(null);
    setArtError(null);
    setThreadsError(null);
    setShareError(null);
    setDocsDisabled(false);
    setArtDisabled(false);
    setThreadsDisabled(false);
    setShareDisabled(false);
  }, []);

  const handleSelectRoom = useCallback(
    (nextRoomId: string) => {
      if (nextRoomId === selectedRoomId) return;
      prevRoomIdRef.current = nextRoomId;
      resetRoomScopedState();
      setSelectedRoomId(nextRoomId);
    },
    [resetRoomScopedState, selectedRoomId],
  );

  useEffect(() => {
    if (prevRoomIdRef.current !== selectedRoomId) {
      prevRoomIdRef.current = selectedRoomId;
      resetRoomScopedState();
    }
  }, [resetRoomScopedState, selectedRoomId]);

  useEffect(() => {
    if (rooms.length > 0 && (!selectedRoomId || !rooms.some((r) => r.id === selectedRoomId))) {
      handleSelectRoom(rooms[0]!.id);
    }
  }, [handleSelectRoom, rooms, selectedRoomId]);

  useEffect(() => {
    document.title = "Collaboration & Artifacts · Kumiro Console";
  }, []);

  const selectTab = (next: W3TabId) => {
    setActiveTab(next);
    setSearchParams((prev) => {
      const updated = new URLSearchParams(prev);
      updated.set("tab", next);
      return updated;
    });
  };

  const loadDocDetail = useCallback(
    async (docId: string) => {
      if (!orgId || !selectedRoomId) return;
      try {
        const [detail, vers] = await Promise.all([
          getCollabDoc(orgId, selectedRoomId, docId),
          listDocVersions(orgId, selectedRoomId, docId),
        ]);
        setActiveDoc(detail);
        setEditorText(detail.plain_text);
        setVersions(vers.items);
      } catch (err) {
        if (isFeatureDisabledError(err)) {
          setDocsDisabled(true);
        } else {
          setDocsError(errorText(err, "Unable to load document details."));
        }
      }
    },
    [orgId, selectedRoomId],
  );

  const loadArtifactDetail = useCallback(
    async (artifactId: string) => {
      if (!orgId || !selectedRoomId) return;
      try {
        const detail = await getRichArtifact(orgId, selectedRoomId, artifactId);
        setActiveArtifact(detail.artifact);
        setReviews(detail.reviews);
        setComments(detail.comments);
      } catch (err) {
        if (isFeatureDisabledError(err)) {
          setArtDisabled(true);
        } else {
          setArtError(errorText(err, "Unable to load artifact details."));
        }
      }
    },
    [orgId, selectedRoomId],
  );

  const loadThreadDetail = useCallback(
    async (threadId: string) => {
      if (!orgId || !selectedRoomId) return;
      try {
        const detail = await getThread(orgId, selectedRoomId, threadId);
        setActiveThread(detail);
      } catch (err) {
        if (isFeatureDisabledError(err)) {
          setThreadsDisabled(true);
        } else {
          setThreadsError(errorText(err, "Unable to load thread messages."));
        }
      }
    },
    [orgId, selectedRoomId],
  );

  const loadSharesForArtifact = useCallback(
    async (artifactId: string) => {
      if (!orgId || !selectedRoomId || !artifactId) {
        setShares([]);
        return;
      }
      setShareLoading(true);
      setShareError(null);
      try {
        const res = await listArtifactShares(orgId, selectedRoomId, artifactId);
        setShareDisabled(false);
        setShares(res.items);
      } catch (err) {
        if (isFeatureDisabledError(err)) {
          setShareDisabled(true);
          setShares([]);
        } else {
          setShareError(errorText(err, "Unable to load external shares."));
        }
      } finally {
        setShareLoading(false);
      }
    },
    [orgId, selectedRoomId],
  );

  const loadRoomW3 = useCallback(async () => {
    if (!orgId || !selectedRoomId) return;
    const seq = ++roomLoadSeqRef.current;
    const targetRoomId = selectedRoomId;
    setDocsLoading(true);
    setArtLoading(true);
    setThreadsLoading(true);
    setDocsError(null);
    setArtError(null);
    setThreadsError(null);
    setShareError(null);

    const [docsRes, artsRes, thrRes] = await Promise.allSettled([
      listCollabDocs(orgId, targetRoomId),
      listRichArtifacts(orgId, targetRoomId),
      listThreads(orgId, targetRoomId),
    ]);
    if (roomLoadSeqRef.current !== seq) return;

    if (docsRes.status === "fulfilled") {
      setDocsDisabled(false);
      setDocs(docsRes.value.items);
      const firstDoc = docsRes.value.items[0] ?? null;
      if (firstDoc) {
        setActiveDoc(firstDoc);
        setEditorText(firstDoc.plain_text);
        await loadDocDetail(firstDoc.id);
        if (roomLoadSeqRef.current !== seq) return;
      } else {
        setActiveDoc(null);
        setEditorText("");
        setVersions([]);
      }
    } else if (isFeatureDisabledError(docsRes.reason)) {
      setDocsDisabled(true);
      setDocs([]);
      setActiveDoc(null);
    } else {
      setDocsError(errorText(docsRes.reason, "Unable to load collaborative docs."));
    }
    setDocsLoading(false);

    if (artsRes.status === "fulfilled") {
      setArtDisabled(false);
      setArtifacts(artsRes.value.items);
      const firstArt = artsRes.value.items[0] ?? null;
      if (firstArt) {
        setActiveArtifact(firstArt);
        setShareArtifactId(firstArt.id);
        setShareArtifactRoomId(targetRoomId);
        await loadArtifactDetail(firstArt.id);
        if (roomLoadSeqRef.current !== seq) return;
      } else {
        setActiveArtifact(null);
        setShareArtifactId("");
        setShareArtifactRoomId(targetRoomId);
        setShares([]);
        setReviews([]);
        setComments([]);
      }
    } else if (isFeatureDisabledError(artsRes.reason)) {
      setArtDisabled(true);
      setArtifacts([]);
      setActiveArtifact(null);
      setShareArtifactId("");
      setShareArtifactRoomId(targetRoomId);
      setShares([]);
    } else {
      setArtError(errorText(artsRes.reason, "Unable to load rich artifacts."));
    }
    setArtLoading(false);

    if (thrRes.status === "fulfilled") {
      setThreadsDisabled(false);
      setThreads(thrRes.value.items);
      const firstThread = thrRes.value.items[0] ?? null;
      if (firstThread) {
        setActiveThread(firstThread);
        await loadThreadDetail(firstThread.id);
        if (roomLoadSeqRef.current !== seq) return;
      } else {
        setActiveThread(null);
      }
    } else if (isFeatureDisabledError(thrRes.reason)) {
      setThreadsDisabled(true);
      setThreads([]);
      setActiveThread(null);
    } else {
      setThreadsError(errorText(thrRes.reason, "Unable to load threads."));
    }
    setThreadsLoading(false);
  }, [loadArtifactDetail, loadDocDetail, loadThreadDetail, orgId, selectedRoomId]);

  useEffect(() => {
    void loadRoomW3();
  }, [loadRoomW3]);

  useEffect(() => {
    if (shareArtifactId && shareArtifactRoomId === selectedRoomId) {
      void loadSharesForArtifact(shareArtifactId);
    }
  }, [loadSharesForArtifact, selectedRoomId, shareArtifactId, shareArtifactRoomId]);

  const filteredArtifacts = useMemo(() => {
    if (kindFilter === "all") return artifacts;
    return artifacts.filter((a) => a.kind === kindFilter);
  }, [artifacts, kindFilter]);

  const selectedShareArtifact = useMemo(() => {
    const roomArtifacts = artifacts.filter((a) => !a.room_id || a.room_id === selectedRoomId);
    const matched =
      shareArtifactRoomId === selectedRoomId
        ? roomArtifacts.find((a) => a.id === shareArtifactId)
        : undefined;
    const activeForRoom =
      activeArtifact && (!activeArtifact.room_id || activeArtifact.room_id === selectedRoomId)
        ? activeArtifact
        : null;
    return matched ?? activeForRoom ?? roomArtifacts[0] ?? null;
  }, [activeArtifact, artifacts, selectedRoomId, shareArtifactId, shareArtifactRoomId]);

  // Handlers: Tab 1 (Live Doc)
  const handleCreateDoc = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !newDocTitle.trim() || creatingDoc) return;
    setCreatingDoc(true);
    setDocsError(null);
    try {
      const created = await createCollabDoc(orgId, selectedRoomId, {
        title: newDocTitle.trim(),
        initial_text: newDocInitial,
      });
      setDocs((prev) => [created, ...prev]);
      setActiveDoc(created);
      setEditorText(created.plain_text);
      setNewDocTitle("");
      setNewDocInitial("");
      setCreateDocOpen(false);
      const vers = await listDocVersions(orgId, selectedRoomId, created.id);
      setVersions(vers.items);
      pushToast({ tone: "success", title: "Created CRDT live document" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDocsDisabled(true);
      } else {
        setDocsError(errorText(err, "Failed to create live document."));
      }
    } finally {
      setCreatingDoc(false);
    }
  };

  const handleSyncDoc = async () => {
    if (!orgId || !selectedRoomId || !activeDoc || syncingDoc) return;
    setSyncingDoc(true);
    setDocsError(null);
    const docSnapshot = activeDoc;
    try {
      const updated = await syncCollabDoc(orgId, selectedRoomId, docSnapshot.id, {
        previous_text: docSnapshot.plain_text,
        replace_text: editorText,
        previous_length: docSnapshot.plain_text.length,
      });
      setActiveDoc((prev) => {
        const preservedCursors = hasExplicitCursors(updated)
          ? updated.cursors
          : prev && prev.id === updated.id
            ? prev.cursors
            : docSnapshot.cursors;
        return { ...updated, cursors: preservedCursors };
      });
      setEditorText(updated.plain_text);
      setDocs((prev) =>
        prev.map((d) =>
          d.id === updated.id
            ? {
                ...updated,
                cursors: hasExplicitCursors(updated) ? updated.cursors : d.cursors,
              }
            : d,
        ),
      );
      const vers = await listDocVersions(orgId, selectedRoomId, updated.id);
      setVersions(vers.items);
      pushToast({ tone: "success", title: `Synced document v${updated.version}` });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDocsDisabled(true);
      } else {
        setDocsError(errorText(err, "Failed to sync CRDT update."));
      }
    } finally {
      setSyncingDoc(false);
    }
  };

  const handleBroadcastCursor = async () => {
    if (!orgId || !selectedRoomId || !activeDoc) return;
    try {
      const res = await updateCollabCursor(orgId, selectedRoomId, activeDoc.id, {
        anchor: editorText.length,
        head: editorText.length,
        color: themes.light.accent,
        status: "editing",
        display_name: user.display_name,
      });
      setActiveDoc((prev) => (prev ? { ...prev, cursors: res.cursors } : prev));
      pushToast({ tone: "info", title: "Awareness cursor updated" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDocsDisabled(true);
      } else {
        setDocsError(errorText(err, "Failed to update cursor awareness."));
      }
    }
  };

  const handleRestoreVersion = async (version: number) => {
    if (!orgId || !selectedRoomId || !activeDoc || restoringVer !== null) return;
    setRestoringVer(version);
    setDocsError(null);
    const docSnapshot = activeDoc;
    try {
      const restored = await restoreDocVersion(orgId, selectedRoomId, docSnapshot.id, version);
      setActiveDoc((prev) => {
        const preservedCursors = hasExplicitCursors(restored)
          ? restored.cursors
          : prev && prev.id === restored.id
            ? prev.cursors
            : docSnapshot.cursors;
        return { ...restored, cursors: preservedCursors };
      });
      setEditorText(restored.plain_text);
      setDocs((prev) =>
        prev.map((d) =>
          d.id === restored.id
            ? {
                ...restored,
                cursors: hasExplicitCursors(restored) ? restored.cursors : d.cursors,
              }
            : d,
        ),
      );
      const vers = await listDocVersions(orgId, selectedRoomId, restored.id);
      setVersions(vers.items);
      pushToast({ tone: "success", title: `Restored v${version} as v${restored.version}` });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setDocsDisabled(true);
      } else {
        setDocsError(errorText(err, "Failed to restore document version."));
      }
    } finally {
      setRestoringVer(null);
    }
  };

  // Handlers: Tab 2 (Rich Artifacts)
  const handleCreateArtifact = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !newArtTitle.trim() || creatingArt) return;
    setCreatingArt(true);
    setArtError(null);
    try {
      const created = await createRichArtifact(orgId, selectedRoomId, {
        kind: newArtKind,
        title: newArtTitle.trim(),
        content: defaultContentForKind(newArtKind, newArtBody, newArtPath, newArtMime),
        ...(newArtKind === "code" && newArtPrUrl.trim()
          ? { linked_pr_url: newArtPrUrl.trim() }
          : {}),
        ...(newArtKind === "media" && newArtMime.trim() ? { mime_type: newArtMime.trim() } : {}),
      });
      setArtifacts((prev) => [created, ...prev]);
      setActiveArtifact(created);
      setReviews(created.reviews ?? []);
      setComments(created.comments ?? []);
      if (!shareArtifactId || shareArtifactRoomId !== selectedRoomId) {
        setShareArtifactId(created.id);
        setShareArtifactRoomId(selectedRoomId);
      }
      setNewArtTitle("");
      setNewArtBody("");
      setNewArtPath("");
      setNewArtPrUrl("");
      setCreateArtOpen(false);
      pushToast({ tone: "success", title: `Created ${created.kind} artifact` });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to create rich artifact."));
      }
    } finally {
      setCreatingArt(false);
    }
  };

  const handleReviewAction = async (action: ArtifactReviewAction) => {
    if (!orgId || !selectedRoomId || !activeArtifact || reviewing) return;
    setReviewing(true);
    setArtError(null);
    try {
      const res = await reviewRichArtifact(orgId, selectedRoomId, activeArtifact.id, {
        action,
        ...(reviewNote.trim() ? { note: reviewNote.trim() } : {}),
      });
      setActiveArtifact(res.artifact);
      setArtifacts((prev) => prev.map((a) => (a.id === res.artifact.id ? res.artifact : a)));
      if (res.review) {
        setReviews((prev) => [...prev, res.review!]);
      }
      setReviewNote("");
      pushToast({
        tone: "success",
        title: `Artifact status: ${reviewLabel(res.artifact.review_status)}`,
      });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to submit artifact review."));
      }
    } finally {
      setReviewing(false);
    }
  };

  const handleAddComment = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !orgId ||
      !selectedRoomId ||
      !activeArtifact ||
      !commentRef.trim() ||
      !commentBody.trim() ||
      addingComment
    ) {
      return;
    }
    setAddingComment(true);
    setArtError(null);
    try {
      const created = await addArtifactComment(orgId, selectedRoomId, activeArtifact.id, {
        anchor_kind: commentKind,
        anchor_ref: commentRef.trim(),
        body: commentBody.trim(),
      });
      setComments((prev) => [...prev, created]);
      setCommentBody("");
      pushToast({ tone: "success", title: "Comment added" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to add comment."));
      }
    } finally {
      setAddingComment(false);
    }
  };

  const handleResolveComment = async (commentId: string) => {
    if (!orgId || !selectedRoomId || !activeArtifact) return;
    try {
      const resolved = await resolveArtifactComment(
        orgId,
        selectedRoomId,
        activeArtifact.id,
        commentId,
      );
      setComments((prev) => prev.map((c) => (c.id === commentId ? resolved : c)));
      pushToast({ tone: "info", title: "Comment resolved" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to resolve comment."));
      }
    }
  };

  const handleUploadArtifactMedia = async (file: File) => {
    if (!orgId || !selectedRoomId || !activeArtifact || uploadingMedia) return;
    setUploadingMedia(true);
    setArtError(null);
    try {
      const mime = file.type || activeArtifact.mime_type || "application/octet-stream";
      const updated = await uploadArtifactMedia(
        orgId,
        selectedRoomId,
        activeArtifact.id,
        file,
        mime,
      );
      const merged: RichArtifactRecord = {
        ...activeArtifact,
        ...updated,
        id: updated.id || activeArtifact.id,
        kind: activeArtifact.kind,
        title:
          updated.title && updated.title !== "Untitled Artifact"
            ? updated.title
            : activeArtifact.title,
        content:
          Object.keys(updated.content).length > 0
            ? { ...activeArtifact.content, ...updated.content }
            : {
                ...activeArtifact.content,
                ...(file.name ? { filename: file.name } : {}),
                mime_type: mime,
              },
        review_status: updated.id ? updated.review_status : activeArtifact.review_status,
      };
      setActiveArtifact(merged);
      setArtifacts((prev) => prev.map((a) => (a.id === merged.id ? merged : a)));
      pushToast({ tone: "success", title: "Uploaded media binary" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to upload media binary."));
      }
    } finally {
      setUploadingMedia(false);
    }
  };

  const handleDownloadArtifactMedia = async () => {
    if (!orgId || !selectedRoomId || !activeArtifact) return;
    setArtError(null);
    try {
      const filename = String(activeArtifact.content?.filename ?? activeArtifact.title);
      await downloadArtifactMedia(orgId, selectedRoomId, activeArtifact.id, filename);
      pushToast({ tone: "success", title: "Downloaded media binary" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setArtDisabled(true);
      } else {
        setArtError(errorText(err, "Failed to download media binary."));
      }
    }
  };

  // Handlers: Tab 3 (Threads)
  const handleCreateThread = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !newThreadTitle.trim() || creatingThread) return;
    setCreatingThread(true);
    setThreadsError(null);
    try {
      const created = await createThread(orgId, selectedRoomId, {
        title: newThreadTitle.trim(),
        ...(newThreadTaskId.trim() ? { linked_task_id: newThreadTaskId.trim() } : {}),
        ...(newThreadMsg.trim() ? { initial_message: newThreadMsg.trim() } : {}),
      });
      setThreads((prev) => [created, ...prev]);
      setActiveThread(created);
      setNewThreadTitle("");
      setNewThreadTaskId("");
      setNewThreadMsg("");
      setCreateThreadOpen(false);
      pushToast({ tone: "success", title: "Thread created" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setThreadsDisabled(true);
      } else {
        setThreadsError(errorText(err, "Failed to create thread."));
      }
    } finally {
      setCreatingThread(false);
    }
  };

  const handleReplyThread = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !activeThread || !replyBody.trim() || replying) return;
    setReplying(true);
    setThreadsError(null);
    try {
      const res = await replyThread(orgId, selectedRoomId, activeThread.id, {
        body: replyBody.trim(),
        ...(replyTaskId.trim() ? { linked_task_id: replyTaskId.trim() } : {}),
      });
      setActiveThread((prev) => {
        if (!prev) return prev;
        if (res.thread) return res.thread;
        return {
          ...prev,
          message_count: prev.message_count + 1,
          messages: [...prev.messages, res.message],
        };
      });
      setReplyBody("");
      setReplyTaskId("");
      pushToast({ tone: "success", title: "Reply posted" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setThreadsDisabled(true);
      } else {
        setThreadsError(errorText(err, "Failed to post thread reply."));
      }
    } finally {
      setReplying(false);
    }
  };

  const handleSummarizeThread = async () => {
    if (!orgId || !selectedRoomId || !activeThread || summarizing) return;
    setSummarizing(true);
    setThreadsError(null);
    try {
      const updated = await summarizeThread(orgId, selectedRoomId, activeThread.id);
      const merged: MessageThreadRecord = {
        ...activeThread,
        ...updated,
        id: updated.id || activeThread.id,
        title:
          updated.title && updated.title !== "Untitled Thread" ? updated.title : activeThread.title,
        messages: updated.messages.length > 0 ? updated.messages : activeThread.messages,
      };
      setActiveThread(merged);
      setThreads((prev) => prev.map((t) => (t.id === merged.id ? merged : t)));
      pushToast({ tone: "success", title: "Thread summarized" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setThreadsDisabled(true);
      } else {
        setThreadsError(errorText(err, "Failed to summarize thread."));
      }
    } finally {
      setSummarizing(false);
    }
  };

  // Handlers: Tab 4 (Share & Export)
  const handleCreateShare = async (e: FormEvent) => {
    e.preventDefault();
    if (!orgId || !selectedRoomId || !selectedShareArtifact || creatingShare) return;
    const ttlSeconds = Number.parseInt(shareTtl, 10);
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      setShareError("Share expiration must be a positive TTL.");
      return;
    }
    const ttlHours = Math.max(1, Math.round(ttlSeconds / 3600));
    setCreatingShare(true);
    setShareError(null);
    try {
      const created = await createArtifactShare(orgId, selectedRoomId, selectedShareArtifact.id, {
        ttl_hours: ttlHours,
        ...(sharePassword.trim() ? { password: sharePassword.trim() } : {}),
        allow_export: shareAllowExport,
      });
      setLatestCreatedShare(created);
      setShares((prev) => [created, ...prev]);
      setSharePassword("");
      pushToast({ tone: "success", title: "Expiring share link created" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setShareDisabled(true);
      } else {
        setShareError(errorText(err, "Failed to create share link."));
      }
    } finally {
      setCreatingShare(false);
    }
  };

  const handleRevokeShare = async (shareId: string) => {
    if (!orgId || !selectedRoomId) return;
    try {
      const revoked = await revokeShare(orgId, selectedRoomId, shareId);
      setShares((prev) =>
        prev.map((s) =>
          s.id === shareId
            ? {
                ...s,
                ...(revoked.id ? revoked : {}),
                revoked_at: revoked.revoked_at ?? new Date().toISOString(),
              }
            : s,
        ),
      );
      pushToast({ tone: "info", title: "Share link revoked" });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setShareDisabled(true);
      } else {
        setShareError(errorText(err, "Failed to revoke share link."));
      }
    }
  };

  const copySharePath = async (sharePath: string) => {
    const fullUrl = resolveShareUrl(sharePath);
    try {
      await navigator.clipboard?.writeText(fullUrl);
      pushToast({ tone: "success", title: "Share path copied" });
    } catch {
      pushToast({ tone: "info", title: fullUrl });
    }
  };

  const handleExportArtifact = async (format: ArtifactExportFormat) => {
    if (!orgId || !selectedRoomId || !selectedShareArtifact) return;
    setShareError(null);
    try {
      const res = await downloadArtifactExport(
        orgId,
        selectedRoomId,
        selectedShareArtifact.id,
        format,
        selectedShareArtifact.title,
      );
      pushToast({ tone: "success", title: `Downloaded ${res.filename}` });
    } catch (err) {
      if (isFeatureDisabledError(err)) {
        setShareDisabled(true);
      } else {
        setShareError(errorText(err, "Failed to export artifact."));
      }
    }
  };

  const exportButtons: ReadonlyArray<{ format: ArtifactExportFormat; label: string }> = [
    { format: "pdf", label: "Export PDF" },
    { format: "md", label: "Export Markdown" },
    { format: "zip", label: "Export ZIP" },
  ];

  return (
    <div translate="no" className="notranslate min-w-0 max-w-full space-y-5 p-4 sm:p-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
        <div className="flex min-w-0 items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]">
            <CrdtLiveStageIcon size={20} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[22px] font-bold tracking-[-0.03em] text-[var(--k-text)]">
              Collaboration & Rich Artifacts
            </h1>
            <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
              Co-edit CRDT documents with live human/agent cursors, review 6 rich artifact formats,
              summarize room threads, and issue expiring external shares.
            </p>
          </div>
        </div>

        <div className="w-full sm:w-auto sm:min-w-[220px]">
          <label
            htmlFor="w3-room-select"
            className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
          >
            Target Room
          </label>
          <select
            id="w3-room-select"
            value={selectedRoomId}
            onChange={(e) => handleSelectRoom(e.target.value)}
            disabled={rooms.length === 0}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
          >
            {rooms.length === 0 ? (
              <option value="">No active rooms</option>
            ) : (
              rooms.map((room) => (
                <option key={room.id} value={room.id}>
                  #{room.name}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {/* 4-Tab Switcher */}
      <div
        role="tablist"
        aria-label="W3 collaboration modules"
        className="flex flex-wrap gap-1.5 rounded-[14px] border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-1.5"
      >
        {TAB_OPTIONS.map((tab) => {
          const selected = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              id={`w3-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`w3-panel-${tab.id}`}
              onClick={() => selectTab(tab.id)}
              className={`inline-flex items-center gap-2 rounded-[10px] border px-3.5 py-2 text-[13px] font-semibold transition-all duration-[var(--k-motion-fast)] ${
                selected
                  ? "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-accent)] shadow-[var(--k-shadow-xs)]"
                  : "border-transparent bg-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
              }`}
            >
              {tab.id === "doc" && <CrdtLiveStageIcon size={16} />}
              {tab.id === "artifacts" && <Layers className="h-4 w-4" aria-hidden="true" />}
              {tab.id === "threads" && <MessageSquare className="h-4 w-4" aria-hidden="true" />}
              {tab.id === "share" && <Share2 className="h-4 w-4" aria-hidden="true" />}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Panel 1: Live Doc (CRDT) — Data-First Stage with + New Doc Modal */}
      {activeTab === "doc" && (
        <section
          id="w3-panel-doc"
          role="tabpanel"
          aria-labelledby="w3-tab-doc"
          className="space-y-4"
        >
          {docsDisabled ? (
            <FeatureDisabledBanner moduleLabel="Real-Time CRDT Collaboration" />
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    Live CRDT Documents ({docs.length})
                  </span>
                </div>
                <button
                  type="button"
                  disabled={!selectedRoomId}
                  onClick={() => setCreateDocOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  New Doc
                </button>
              </div>

              {docsError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{docsError}</span>
                </div>
              )}

              {docsLoading ? (
                <SkeletonRows rows={3} />
              ) : !activeDoc ? (
                <EmptyState
                  title="No collaborative docs yet"
                  description="Create a Yjs CRDT document to co-edit in real time with room agents."
                  action={
                    <button
                      type="button"
                      disabled={!selectedRoomId}
                      onClick={() => setCreateDocOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      New Doc
                    </button>
                  }
                />
              ) : (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                  <div className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 lg:col-span-8">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor="w3-doc-select"
                          className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                        >
                          Active Document
                        </label>
                        <select
                          id="w3-doc-select"
                          value={activeDoc.id}
                          onChange={(e) => void loadDocDetail(e.target.value)}
                          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] font-semibold text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                        >
                          {docs.map((doc) => (
                            <option key={doc.id} value={doc.id}>
                              {doc.title}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="flex items-center gap-2">
                        <Badge tone="accent">{`v${activeDoc.version}`}</Badge>
                        <Badge tone="neutral">{activeDoc.updated_by_type}</Badge>
                      </div>
                    </div>

                    {/* Live Human/Agent Awareness Cursors */}
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase">
                          Live Awareness Cursors ({activeDoc.cursors.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleBroadcastCursor()}
                          className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                        >
                          Broadcast Cursor
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {activeDoc.cursors.length === 0 ? (
                          <span className="text-[12.5px] text-[var(--k-text-muted)]">
                            No active collaborator cursors.
                          </span>
                        ) : (
                          activeDoc.cursors.map((cursor, idx) => (
                            <div
                              key={`${cursor.actor_type}-${cursor.actor_id}`}
                              className="inline-flex items-center gap-2 rounded-full border border-[var(--k-border)] bg-[var(--k-bg-elevated)] px-3 py-1 text-[12px] shadow-[var(--k-shadow-xs)]"
                            >
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{
                                  backgroundColor: resolveCollabCursorColor(cursor, idx),
                                }}
                                aria-hidden="true"
                              />
                              {cursor.actor_type === "employee" ? (
                                <Bot
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--k-violet)]"
                                  aria-hidden="true"
                                />
                              ) : (
                                <User
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--k-accent)]"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="font-medium text-[var(--k-text)]">
                                {cursor.display_name}
                              </span>
                              <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                                {cursor.status} · {cursor.anchor}:{cursor.head}
                              </span>
                            </div>
                          ))
                        )}
                      </div>
                    </div>

                    {/* Collaborative Editor */}
                    <div>
                      <label
                        htmlFor="w3-doc-editor"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        CRDT Document Content
                      </label>
                      <textarea
                        id="w3-doc-editor"
                        rows={10}
                        value={editorText}
                        onChange={(e) => setEditorText(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3.5 font-mono text-[13px] leading-relaxed text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                        Updated{" "}
                        {Number.isNaN(Date.parse(activeDoc.updated_at))
                          ? activeDoc.updated_at
                          : `${new Date(activeDoc.updated_at).toISOString().slice(0, 16).replace("T", " ")} UTC`}
                      </span>
                      <button
                        type="button"
                        disabled={syncingDoc}
                        onClick={() => void handleSyncDoc()}
                        className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        {syncingDoc ? "Syncing…" : "Save / Sync Update"}
                      </button>
                    </div>
                  </div>

                  {/* Version History */}
                  <div className="min-w-0 space-y-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 lg:col-span-4">
                    <h3 className="font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                      Version History ({versions.length})
                    </h3>
                    {versions.length === 0 ? (
                      <p className="text-[12.5px] text-[var(--k-text-muted)]">
                        Snapshots appear automatically on every CRDT sync.
                      </p>
                    ) : (
                      <div className="space-y-2.5">
                        {versions.map((snap) => (
                          <div
                            key={snap.id}
                            className="rounded-xl border border-[var(--k-border-subtle)] bg-[var(--k-bg-elevated)] p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge tone="accent">{`v${snap.version}`}</Badge>
                                <Badge tone="neutral">{snap.actor_type}</Badge>
                                {snap.restored_from_version !== null && (
                                  <Badge tone="violet">
                                    {`from v${snap.restored_from_version}`}
                                  </Badge>
                                )}
                              </div>
                              <button
                                type="button"
                                disabled={restoringVer !== null}
                                onClick={() => void handleRestoreVersion(snap.version)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)] hover:text-[var(--k-accent)] disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                                Restore
                              </button>
                            </div>
                            <p className="mt-1.5 mb-0 line-clamp-2 font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                              {snap.plain_text || "(empty)"}
                            </p>
                            <div className="mt-1 break-all font-mono text-[10.5px] text-[var(--k-text-muted)]">
                              {snap.actor_id} · {snap.created_at}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Panel 2: Rich Artifacts & Review — Data-First Workspace with + New Artifact Modal */}
      {activeTab === "artifacts" && (
        <section
          id="w3-panel-artifacts"
          role="tabpanel"
          aria-labelledby="w3-tab-artifacts"
          className="space-y-4"
        >
          {artDisabled ? (
            <FeatureDisabledBanner moduleLabel="Rich Artifacts & Review Workflow" />
          ) : (
            <>
              {/* Kind Filter Bar + Primary + New Artifact CTA */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--k-border)] bg-[var(--k-surface)] p-2.5 shadow-[var(--k-shadow-xs)]">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setKindFilter("all")}
                    className={`rounded-[9px] border px-3 py-1.5 font-mono text-[11.5px] font-medium transition-colors ${
                      kindFilter === "all"
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        : "border-transparent bg-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                    }`}
                  >
                    All ({artifacts.length})
                  </button>
                  {ARTIFACT_KINDS.map((k) => (
                    <button
                      key={k.id}
                      type="button"
                      onClick={() => setKindFilter(k.id)}
                      className={`rounded-[9px] border px-3 py-1.5 font-mono text-[11.5px] font-medium transition-colors ${
                        kindFilter === k.id
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-transparent bg-transparent text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)] hover:text-[var(--k-text)]"
                      }`}
                    >
                      {k.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={!selectedRoomId}
                  onClick={() => setCreateArtOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  New Artifact
                </button>
              </div>

              {artError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{artError}</span>
                </div>
              )}

              {artLoading ? (
                <SkeletonRows rows={3} />
              ) : filteredArtifacts.length === 0 ? (
                <EmptyState
                  title="No rich artifacts found"
                  description="Create a doc, board, code diff, canvas, media, or sheet artifact."
                  action={
                    <button
                      type="button"
                      disabled={!selectedRoomId}
                      onClick={() => setCreateArtOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      New Artifact
                    </button>
                  }
                />
              ) : (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                  {/* Artifact List */}
                  <div className="min-w-0 space-y-2.5 lg:col-span-4">
                    {filteredArtifacts.map((art) => {
                      const Icon = kindIcon(art.kind);
                      const isSelected = activeArtifact?.id === art.id;
                      return (
                        <button
                          key={art.id}
                          type="button"
                          onClick={() => {
                            setActiveArtifact(art);
                            setShareArtifactId(art.id);
                            setShareArtifactRoomId(selectedRoomId);
                            void loadArtifactDetail(art.id);
                          }}
                          className={`flex w-full flex-col gap-1.5 rounded-[16px] border p-3.5 text-left transition-all duration-[var(--k-motion-fast)] ${
                            isSelected
                              ? "border-[var(--k-accent)] bg-[var(--k-surface)] shadow-[var(--k-shadow)] ring-1 ring-[var(--k-accent-border)]"
                              : "border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)]"
                          }`}
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="inline-flex min-w-0 items-center gap-2">
                              <Icon
                                className="h-4 w-4 shrink-0 text-[var(--k-accent)]"
                                aria-hidden="true"
                              />
                              <span className="truncate text-[13.5px] font-semibold text-[var(--k-text)]">
                                {art.title}
                              </span>
                            </span>
                            <Badge tone={reviewTone(art.review_status)}>
                              {reviewLabel(art.review_status)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                            <span>{art.kind}</span>
                            <span>v{art.current_version}</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Active Artifact Detail, Review Workflow, and Comments */}
                  {activeArtifact && (
                    <div className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 lg:col-span-8">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="m-0 text-[16px] font-semibold text-[var(--k-text)]">
                              {activeArtifact.title}
                            </h3>
                            <Badge tone="neutral">{activeArtifact.kind}</Badge>
                            <Badge tone={reviewTone(activeArtifact.review_status)}>
                              {reviewLabel(activeArtifact.review_status)}
                            </Badge>
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-[var(--k-text-muted)]">
                            {activeArtifact.id} · v{activeArtifact.current_version}
                          </div>
                        </div>
                      </div>

                      {/* 6-Type Preview */}
                      <RichArtifactPreview
                        artifact={activeArtifact}
                        linkedDocPlainText={
                          activeArtifact.doc_id
                            ? ((activeDoc?.id === activeArtifact.doc_id
                                ? activeDoc.plain_text
                                : docs.find((d) => d.id === activeArtifact.doc_id)?.plain_text) ??
                              null)
                            : null
                        }
                        showFormulas={showFormulas}
                        onToggleFormulas={() => setShowFormulas((v) => !v)}
                        uploadingMedia={uploadingMedia}
                        onUploadMedia={handleUploadArtifactMedia}
                        onDownloadMedia={handleDownloadArtifactMedia}
                      />

                      {/* Review Status Workflow Bar */}
                      <div className="space-y-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                            Review Workflow
                          </span>
                          {activeArtifact.review_status === "changes_requested" && (
                            <Badge tone="warning">Changes Requested</Badge>
                          )}
                        </div>
                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                          {REVIEW_STEPS.map((step) => {
                            const active = activeArtifact.review_status === step.status;
                            return (
                              <div
                                key={step.status}
                                className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium ${
                                  active
                                    ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                                    : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-muted)]"
                                }`}
                              >
                                <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                                <span className="truncate">{step.label}</span>
                              </div>
                            );
                          })}
                        </div>

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                          <div className="sm:col-span-12">
                            <label
                              htmlFor="w3-review-note"
                              className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                            >
                              Reviewer Note
                            </label>
                            <input
                              id="w3-review-note"
                              type="text"
                              value={reviewNote}
                              onChange={(e) => setReviewNote(e.target.value)}
                              placeholder="Verified schema and deterministic export checksums."
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                            />
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={
                              reviewing ||
                              !canPerformReviewAction(activeArtifact.review_status, "submit_review")
                            }
                            onClick={() => void handleReviewAction("submit_review")}
                            className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                          >
                            Submit for Review
                          </button>
                          <button
                            type="button"
                            disabled={
                              reviewing ||
                              !canPerformReviewAction(
                                activeArtifact.review_status,
                                "request_changes",
                              )
                            }
                            onClick={() => void handleReviewAction("request_changes")}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-warning-border)] bg-[var(--k-warning-soft)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-warning)] hover:opacity-90 disabled:opacity-50"
                          >
                            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            Request Changes
                          </button>
                          <button
                            type="button"
                            disabled={
                              reviewing ||
                              !canPerformReviewAction(activeArtifact.review_status, "approve")
                            }
                            onClick={() => void handleReviewAction("approve")}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={
                              reviewing ||
                              !canPerformReviewAction(activeArtifact.review_status, "publish")
                            }
                            onClick={() => void handleReviewAction("publish")}
                            className="rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-violet)] hover:opacity-90 disabled:opacity-50"
                          >
                            Publish
                          </button>
                        </div>

                        {reviews.length > 0 && (
                          <div className="space-y-1 pt-1">
                            {reviews.map((rev) => (
                              <div
                                key={rev.id}
                                className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--k-text-muted)]"
                              >
                                <span className="font-mono">
                                  {rev.action} → {rev.to_status} by {rev.reviewer_id}
                                </span>
                                {rev.note && <span className="italic">“{rev.note}”</span>}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Anchored Comments */}
                      <div className="space-y-3 rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
                        <div className="flex items-center gap-2">
                          <MessageCircle
                            className="h-4 w-4 text-[var(--k-accent)]"
                            aria-hidden="true"
                          />
                          <h4 className="m-0 font-mono text-[11.5px] text-[var(--k-text-muted)] uppercase">
                            Anchored Comments ({comments.length})
                          </h4>
                        </div>

                        <form
                          onSubmit={(e) => void handleAddComment(e)}
                          className="grid grid-cols-1 gap-2 sm:grid-cols-12"
                        >
                          <div className="sm:col-span-3">
                            <label
                              htmlFor="w3-comment-kind"
                              className="mb-1 block font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase"
                            >
                              Anchor Kind
                            </label>
                            <select
                              id="w3-comment-kind"
                              value={commentKind}
                              onChange={(e) =>
                                setCommentKind(e.target.value as ArtifactCommentAnchorKind)
                              }
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                            >
                              <option value="line">line</option>
                              <option value="region">region</option>
                              <option value="cell">cell</option>
                              <option value="pin">pin</option>
                            </select>
                          </div>
                          <div className="sm:col-span-3">
                            <label
                              htmlFor="w3-comment-ref"
                              className="mb-1 block font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase"
                            >
                              Anchor Ref
                            </label>
                            <input
                              id="w3-comment-ref"
                              type="text"
                              value={commentRef}
                              onChange={(e) => setCommentRef(e.target.value)}
                              placeholder="L14"
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-2 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                            />
                          </div>
                          <div className="sm:col-span-6">
                            <label
                              htmlFor="w3-comment-body"
                              className="mb-1 block font-mono text-[10.5px] text-[var(--k-text-muted)] uppercase"
                            >
                              Comment
                            </label>
                            <div className="flex gap-2">
                              <input
                                id="w3-comment-body"
                                type="text"
                                value={commentBody}
                                onChange={(e) => setCommentBody(e.target.value)}
                                placeholder="Check boundary guard on line 14."
                                className="min-w-0 flex-1 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                              />
                              <button
                                type="submit"
                                disabled={
                                  !commentBody.trim() || !commentRef.trim() || addingComment
                                }
                                className="shrink-0 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                              >
                                Add Comment
                              </button>
                            </div>
                          </div>
                        </form>

                        {comments.length > 0 && (
                          <div className="space-y-2">
                            {comments.map((cmt) => (
                              <div
                                key={cmt.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--k-border)] bg-[var(--k-surface)] px-3 py-2.5"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <Badge tone="violet">
                                      {cmt.anchor_kind}:{cmt.anchor_ref}
                                    </Badge>
                                    <Badge tone={cmt.resolved ? "success" : "warning"}>
                                      {cmt.resolved ? "Resolved" : "Open"}
                                    </Badge>
                                    <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                                      {cmt.author_id}
                                    </span>
                                  </div>
                                  <p className="mb-0 break-words text-[13px] text-[var(--k-text)]">
                                    {cmt.body}
                                  </p>
                                </div>
                                {!cmt.resolved && (
                                  <button
                                    type="button"
                                    onClick={() => void handleResolveComment(cmt.id)}
                                    className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                                  >
                                    Resolve
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Panel 3: Threads — Data-First Threads Stage with + New Thread Modal */}
      {activeTab === "threads" && (
        <section
          id="w3-panel-threads"
          role="tabpanel"
          aria-labelledby="w3-tab-threads"
          className="space-y-4"
        >
          {threadsDisabled ? (
            <FeatureDisabledBanner moduleLabel="Message Threads & Summarization" />
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <GlassBoxThoughtIcon size={16} className="text-[var(--k-accent)]" />
                  <span className="font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    Room Threads ({threads.length})
                  </span>
                </div>
                <button
                  type="button"
                  disabled={!selectedRoomId}
                  onClick={() => setCreateThreadOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] transition-colors hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  New Thread
                </button>
              </div>

              {threadsError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{threadsError}</span>
                </div>
              )}

              {threadsLoading ? (
                <SkeletonRows rows={3} />
              ) : threads.length === 0 ? (
                <EmptyState
                  title="No threads in this room"
                  description="Start a threaded discussion to coordinate tasks and summarize decisions."
                  action={
                    <button
                      type="button"
                      disabled={!selectedRoomId}
                      onClick={() => setCreateThreadOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      New Thread
                    </button>
                  }
                />
              ) : (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                  <div className="min-w-0 space-y-2.5 lg:col-span-4">
                    {threads.map((thr) => {
                      const selected = activeThread?.id === thr.id;
                      return (
                        <button
                          key={thr.id}
                          type="button"
                          onClick={() => void loadThreadDetail(thr.id)}
                          className={`flex w-full flex-col gap-1.5 rounded-[16px] border p-3.5 text-left transition-all duration-[var(--k-motion-fast)] ${
                            selected
                              ? "border-[var(--k-accent)] bg-[var(--k-surface)] shadow-[var(--k-shadow)] ring-1 ring-[var(--k-accent-border)]"
                              : "border-[var(--k-border)] bg-[var(--k-surface)] shadow-[var(--k-shadow-xs)] hover:border-[var(--k-border-strong)]"
                          }`}
                        >
                          <div className="flex w-full items-center justify-between gap-2">
                            <span className="truncate text-[13.5px] font-semibold text-[var(--k-text)]">
                              {thr.title}
                            </span>
                            <Badge tone="neutral">{thr.message_count} msgs</Badge>
                          </div>
                          {thr.linked_task_id && (
                            <div className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--k-violet)]">
                              <Link2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                              <span className="truncate">{thr.linked_task_id}</span>
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {activeThread && (
                    <div className="min-w-0 space-y-4 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 lg:col-span-8">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="m-0 text-[16px] font-semibold text-[var(--k-text)]">
                            {activeThread.title}
                          </h3>
                          <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-[var(--k-text-muted)]">
                            <span>{activeThread.id}</span>
                            {activeThread.linked_task_id && (
                              <Badge tone="violet">Task: {activeThread.linked_task_id}</Badge>
                            )}
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={summarizing}
                          onClick={() => void handleSummarizeThread()}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-violet)] hover:opacity-90 disabled:opacity-50"
                        >
                          <Sparkles className="h-4 w-4" aria-hidden="true" />
                          {summarizing ? "Summarizing…" : "Summarize Thread"}
                        </button>
                      </div>

                      {activeThread.summary_text && (
                        <div className="rounded-xl border border-[var(--k-violet-border)] bg-[var(--k-violet-soft)] p-3.5">
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[var(--k-violet)] uppercase">
                              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                              Thread Summary
                            </span>
                            {activeThread.summarized_at && (
                              <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                                {activeThread.summarized_at}
                              </span>
                            )}
                          </div>
                          <p className="mb-0 whitespace-pre-wrap text-[13px] text-[var(--k-text)]">
                            {activeThread.summary_text}
                          </p>
                        </div>
                      )}

                      <div className="space-y-2.5">
                        {activeThread.messages.map((msg) => (
                          <div
                            key={msg.id}
                            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge tone={msg.author_type === "employee" ? "violet" : "accent"}>
                                  {msg.author_type}
                                </Badge>
                                <span className="font-mono text-[11.5px] font-medium text-[var(--k-text)]">
                                  {msg.author_id}
                                </span>
                                {msg.linked_task_id && (
                                  <Badge tone="neutral">task: {msg.linked_task_id}</Badge>
                                )}
                              </div>
                              <span className="font-mono text-[10.5px] text-[var(--k-text-muted)]">
                                {msg.created_at}
                              </span>
                            </div>
                            <p className="mt-1.5 mb-0 break-words text-[13px] text-[var(--k-text-secondary)]">
                              {msg.body}
                            </p>
                          </div>
                        ))}
                      </div>

                      <form
                        onSubmit={(e) => void handleReplyThread(e)}
                        className="space-y-2.5 border-t border-[var(--k-border)] pt-3"
                      >
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                          <div className="sm:col-span-8">
                            <label
                              htmlFor="w3-reply-body"
                              className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                            >
                              Reply Message
                            </label>
                            <input
                              id="w3-reply-body"
                              type="text"
                              value={replyBody}
                              onChange={(e) => setReplyBody(e.target.value)}
                              placeholder="Confirm CRDT convergence and link follow-up task."
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                            />
                          </div>
                          <div className="sm:col-span-4">
                            <label
                              htmlFor="w3-reply-task-id"
                              className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                            >
                              Link Task ID (optional)
                            </label>
                            <input
                              id="w3-reply-task-id"
                              type="text"
                              value={replyTaskId}
                              onChange={(e) => setReplyTaskId(e.target.value)}
                              placeholder="task_00000000000000000000000000000002"
                              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                            />
                          </div>
                        </div>
                        <div className="flex justify-end">
                          <button
                            type="submit"
                            disabled={!replyBody.trim() || replying}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                          >
                            <Send className="h-3.5 w-3.5" aria-hidden="true" />
                            {replying ? "Sending…" : "Send Reply"}
                          </button>
                        </div>
                      </form>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}

      {/* Panel 4: Share & Export */}
      {activeTab === "share" && (
        <section
          id="w3-panel-share"
          role="tabpanel"
          aria-labelledby="w3-tab-share"
          className="space-y-5"
        >
          {shareDisabled ? (
            <FeatureDisabledBanner moduleLabel="External Shares & Exports" />
          ) : !selectedShareArtifact ? (
            <EmptyState
              title="No artifact selected to share or export"
              description="Create a Rich Artifact first so you can export PDF/Markdown/ZIP or generate an expiring share link."
            />
          ) : (
            <>
              {/* Export & Target Selector Card */}
              <div className="rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div className="min-w-0 flex-1 sm:max-w-sm">
                    <label
                      htmlFor="w3-share-artifact-select"
                      className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                    >
                      Target Artifact
                    </label>
                    <select
                      id="w3-share-artifact-select"
                      value={selectedShareArtifact.id}
                      onChange={(e) => {
                        setShareArtifactId(e.target.value);
                        setShareArtifactRoomId(selectedRoomId);
                      }}
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] font-medium text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                    >
                      {artifacts.map((art) => (
                        <option key={art.id} value={art.id}>
                          {art.title} ({art.kind})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {exportButtons.map((btn) => (
                      <button
                        key={btn.format}
                        type="button"
                        onClick={() => void handleExportArtifact(btn.format)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--k-text)] shadow-[var(--k-shadow-xs)] transition-colors hover:border-[var(--k-accent)] hover:text-[var(--k-accent)]"
                      >
                        <Download
                          className="h-3.5 w-3.5 text-[var(--k-accent)]"
                          aria-hidden="true"
                        />
                        <span>{btn.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {latestCreatedShare?.share_path && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3 shadow-[var(--k-shadow-xs)]"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--k-text)]">
                      Share link ready (shown once)
                    </div>
                    <div className="mt-0.5 break-all font-mono text-[12px] text-[var(--k-accent)]">
                      {resolveShareUrl(latestCreatedShare.share_path)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copySharePath(latestCreatedShare.share_path!)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-text)]"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy Share Path
                  </button>
                </div>
              )}

              {shareError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{shareError}</span>
                </div>
              )}

              <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-12">
                {/* Active External Shares FIRST */}
                <div className="min-w-0 space-y-3 xl:col-span-7">
                  <div className="font-mono text-[11.5px] font-semibold tracking-wider text-[var(--k-text-muted)] uppercase">
                    Active External Shares ({shares.length})
                  </div>
                  {shareLoading ? (
                    <SkeletonRows rows={2} />
                  ) : shares.length === 0 ? (
                    <EmptyState
                      title="No external shares yet"
                      description="Create an expiring share link in the side panel to grant read-only access outside the workspace."
                    />
                  ) : (
                    <div className="space-y-3">
                      {shares.map((shr) => {
                        const expired = isShareExpired(shr);
                        return (
                          <div
                            key={shr.id}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)]"
                          >
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-[12.5px] font-semibold text-[var(--k-text)]">
                                  {shr.id}
                                </span>
                                <Badge
                                  tone={shr.revoked_at ? "danger" : expired ? "warning" : "success"}
                                >
                                  {shr.revoked_at ? "Revoked" : expired ? "Expired" : "Active"}
                                </Badge>
                                {shr.has_password && (
                                  <Badge tone="violet">
                                    <Lock className="h-3 w-3" aria-hidden="true" />
                                    Protected
                                  </Badge>
                                )}
                                <Badge tone="neutral">
                                  {shr.allow_export ? "Exportable" : "View only"}
                                </Badge>
                              </div>
                              <div className="flex flex-wrap items-center gap-3 font-mono text-[11.5px] text-[var(--k-text-muted)]">
                                <span>expires: {shr.expires_at}</span>
                                <span>views: {shr.view_count}</span>
                                {shr.share_path && (
                                  <span className="break-all">
                                    {resolveShareUrl(shr.share_path)}
                                  </span>
                                )}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              {shr.share_path && (
                                <button
                                  type="button"
                                  onClick={() => void copySharePath(shr.share_path!)}
                                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-text)] hover:border-[var(--k-accent)]"
                                >
                                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                  Copy
                                </button>
                              )}
                              {!shr.revoked_at && !expired && (
                                <button
                                  type="button"
                                  onClick={() => void handleRevokeShare(shr.id)}
                                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-danger-border)] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12px] font-semibold text-[var(--k-danger)] hover:opacity-90"
                                >
                                  <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                                  Revoke
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Right Sticky Create Share Form */}
                <form
                  onSubmit={(e) => void handleCreateShare(e)}
                  className="min-w-0 rounded-[18px] border border-[var(--k-border)] bg-[var(--k-surface)] p-4 shadow-[var(--k-shadow-card)] sm:p-5 xl:sticky xl:top-4 xl:col-span-5"
                >
                  <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--k-text)]">
                    Create Expiring External Share
                  </h2>
                  <div className="mt-3.5 space-y-3">
                    <div>
                      <label
                        htmlFor="w3-share-ttl"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Expiration (TTL)
                      </label>
                      <select
                        id="w3-share-ttl"
                        value={shareTtl}
                        onChange={(e) => setShareTtl(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      >
                        <option value="3600">1 hour (3600s)</option>
                        <option value="86400">24 hours (86400s)</option>
                        <option value="604800">7 days (604800s)</option>
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="w3-share-password"
                        className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                      >
                        Password (optional)
                      </label>
                      <input
                        id="w3-share-password"
                        type="password"
                        value={sharePassword}
                        onChange={(e) => setSharePassword(e.target.value)}
                        placeholder="Optional access passphrase"
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
                      />
                    </div>

                    <label
                      htmlFor="w3-share-allow-export"
                      className="inline-flex cursor-pointer items-center gap-2 pt-1 text-[13px] text-[var(--k-text)]"
                    >
                      <input
                        id="w3-share-allow-export"
                        type="checkbox"
                        checked={shareAllowExport}
                        onChange={(e) => setShareAllowExport(e.target.checked)}
                        className="h-4 w-4 accent-[var(--k-accent)]"
                      />
                      <span>Allow public PDF/MD/ZIP export</span>
                    </label>
                  </div>

                  <div className="mt-4 flex justify-end">
                    <button
                      type="submit"
                      disabled={creatingShare}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2.5 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50 sm:w-auto"
                    >
                      <Share2 className="h-4 w-4" aria-hidden="true" />
                      {creatingShare ? "Generating…" : "Create Share Link"}
                    </button>
                  </div>
                </form>
              </div>
            </>
          )}
        </section>
      )}

      {/* Modal 1: Create Live CRDT Doc */}
      <Modal
        open={createDocOpen}
        onClose={() => setCreateDocOpen(false)}
        title="New Collaborative Document"
        subtitle="Create a Yjs CRDT document with live human and agent awareness cursors."
      >
        <form onSubmit={(e) => void handleCreateDoc(e)} className="space-y-4">
          <div>
            <label
              htmlFor="w3-doc-title"
              className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
            >
              Document Title
            </label>
            <input
              id="w3-doc-title"
              type="text"
              required
              value={newDocTitle}
              onChange={(e) => setNewDocTitle(e.target.value)}
              placeholder="Architecture RFC"
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div>
            <label
              htmlFor="w3-doc-initial"
              className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
            >
              Initial Content
            </label>
            <textarea
              id="w3-doc-initial"
              rows={4}
              value={newDocInitial}
              onChange={(e) => setNewDocInitial(e.target.value)}
              placeholder="Shared specification outline..."
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateDocOpen(false)}
              className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!selectedRoomId || !newDocTitle.trim() || creatingDoc}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {creatingDoc ? "Creating…" : "Create Live Doc"}
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal 2: Create Rich Artifact */}
      <Modal
        open={createArtOpen}
        onClose={() => setCreateArtOpen(false)}
        title="Create Rich Artifact"
        subtitle="Add a doc, board, code diff, canvas, media, or spreadsheet artifact to this room."
        maxWidth="max-w-xl"
      >
        <form onSubmit={(e) => void handleCreateArtifact(e)} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label
                htmlFor="w3-art-kind"
                className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
              >
                Artifact Type
              </label>
              <select
                id="w3-art-kind"
                value={newArtKind}
                onChange={(e) => setNewArtKind(e.target.value as RichArtifactKind)}
                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
              >
                {ARTIFACT_KINDS.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.id} ({k.label})
                  </option>
                ))}
              </select>
            </div>

            <div className="sm:col-span-2">
              <label
                htmlFor="w3-art-title"
                className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
              >
                Artifact Title
              </label>
              <input
                id="w3-art-title"
                type="text"
                required
                value={newArtTitle}
                onChange={(e) => setNewArtTitle(e.target.value)}
                placeholder="Release Readiness Checklist"
                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
              />
            </div>

            {(newArtKind === "code" || newArtKind === "media") && (
              <div>
                <label
                  htmlFor="w3-art-filepath"
                  className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                >
                  {newArtKind === "code" ? "File Path" : "Filename"}
                </label>
                <input
                  id="w3-art-filepath"
                  type="text"
                  value={newArtPath}
                  onChange={(e) => setNewArtPath(e.target.value)}
                  placeholder={newArtKind === "code" ? "src/worker.ts" : "topology-diagram.png"}
                  className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                />
              </div>
            )}

            {newArtKind === "code" && (
              <div className="sm:col-span-2">
                <label
                  htmlFor="w3-art-pr-url"
                  className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                >
                  Linked PR URL
                </label>
                <input
                  id="w3-art-pr-url"
                  type="url"
                  value={newArtPrUrl}
                  onChange={(e) => setNewArtPrUrl(e.target.value)}
                  placeholder="https://github.com/kumiro-example/repo/pull/42"
                  className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                />
              </div>
            )}

            {newArtKind === "media" && (
              <div className="sm:col-span-2">
                <label
                  htmlFor="w3-art-mime"
                  className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
                >
                  MIME Type
                </label>
                <input
                  id="w3-art-mime"
                  type="text"
                  value={newArtMime}
                  onChange={(e) => setNewArtMime(e.target.value)}
                  placeholder="image/png"
                  className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                />
              </div>
            )}

            <div className="sm:col-span-3">
              <label
                htmlFor="w3-art-body"
                className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
              >
                Artifact Content / Diff / JSON Payload
              </label>
              <textarea
                id="w3-art-body"
                rows={4}
                value={newArtBody}
                onChange={(e) => setNewArtBody(e.target.value)}
                placeholder="Optional markdown, unified diff, or structured JSON..."
                className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateArtOpen(false)}
              className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!selectedRoomId || !newArtTitle.trim() || creatingArt}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {creatingArt ? "Creating…" : "Create Artifact"}
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal 3: Start Discussion Thread */}
      <Modal
        open={createThreadOpen}
        onClose={() => setCreateThreadOpen(false)}
        title="Start Discussion Thread"
        subtitle="Open a task-linked thread for humans and room agents."
      >
        <form onSubmit={(e) => void handleCreateThread(e)} className="space-y-4">
          <div>
            <label
              htmlFor="w3-thread-title"
              className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
            >
              Thread Title
            </label>
            <input
              id="w3-thread-title"
              type="text"
              required
              value={newThreadTitle}
              onChange={(e) => setNewThreadTitle(e.target.value)}
              placeholder="Rollout checklist & CRDT edge cases"
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div>
            <label
              htmlFor="w3-thread-task-id"
              className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
            >
              Linked Task ID (optional)
            </label>
            <input
              id="w3-thread-task-id"
              type="text"
              value={newThreadTaskId}
              onChange={(e) => setNewThreadTaskId(e.target.value)}
              placeholder="task_00000000000000000000000000000001"
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div>
            <label
              htmlFor="w3-thread-initial-msg"
              className="mb-1 block font-mono text-[11px] font-semibold text-[var(--k-text-muted)] uppercase"
            >
              Opening Message (optional)
            </label>
            <textarea
              id="w3-thread-initial-msg"
              rows={3}
              value={newThreadMsg}
              onChange={(e) => setNewThreadMsg(e.target.value)}
              placeholder="Kick off review on PR #42 and linked migration tasks."
              className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)] focus:bg-[var(--k-surface)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setCreateThreadOpen(false)}
              className="rounded-xl px-4 py-2 text-[13px] text-[var(--k-text-secondary)] hover:bg-[var(--k-hover)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!selectedRoomId || !newThreadTitle.trim() || creatingThread}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] shadow-[var(--k-shadow)] hover:bg-[var(--k-accent-hover)] disabled:opacity-50"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              {creatingThread ? "Creating…" : "Create Thread"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}

export default W3CollabPage;
