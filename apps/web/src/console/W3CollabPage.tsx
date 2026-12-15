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
  User,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { errorText } from "../api/kumiro";
import {
  addArtifactComment,
  createArtifactShare,
  createCollabDoc,
  createRichArtifact,
  createThread,
  downloadArtifactExport,
  getCollabDoc,
  getRichArtifact,
  getThread,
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
import { Badge, EmptyState, SkeletonRows, useToast } from "../shared/ui";
import { useConsole } from "./ConsoleLayout";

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

function expandRangeValues(
  startRef: string,
  endRef: string,
  cells: Record<string, unknown>,
  visited: Set<string>,
  memo: Map<string, string>,
  evalState: { steps: number },
): number[] {
  const start = parseCellCoord(startRef);
  const end = parseCellCoord(endRef);
  if (!start || !end) return [];
  const rowSpan = Math.abs(end.row - start.row) + 1;
  const colSpan = Math.abs(end.col - start.col) + 1;
  if (rowSpan * colSpan > MAX_UI_SHEET_RANGE_CELLS) {
    return [];
  }
  const nums: number[] = [];
  for (let r = Math.min(start.row, end.row); r <= Math.max(start.row, end.row); r++) {
    for (let c = Math.min(start.col, end.col); c <= Math.max(start.col, end.col); c++) {
      const key = `${colName(c)}${r + 1}`;
      const val = Number(evaluateSheetCell(key, cells, visited, memo, evalState));
      if (Number.isFinite(val)) nums.push(val);
    }
  }
  return nums;
}

export function evaluateSheetCell(
  cellKey: string,
  cells: Record<string, unknown>,
  visited = new Set<string>(),
  memo = new Map<string, string>(),
  evalState: { steps: number } = { steps: 0 },
): string {
  const cached = memo.get(cellKey);
  if (cached !== undefined) return cached;
  evalState.steps += 1;
  if (evalState.steps > MAX_UI_SHEET_EVAL_STEPS) return "#LIMIT";
  const raw = cells[cellKey];
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "number") return String(raw);
  const text = String(raw).trim();
  if (!text.startsWith("=")) return text;
  if (visited.has(cellKey)) return "#CYCLE";
  const nextVisited = new Set(visited);
  nextVisited.add(cellKey);

  let out = text;
  const fnMatch = /^=(SUM|AVG|MIN|MAX)\(([A-Z]+\d+):([A-Z]+\d+)\)$/i.exec(text);
  if (fnMatch && fnMatch[1] && fnMatch[2] && fnMatch[3]) {
    const fn = fnMatch[1].toUpperCase();
    const values = expandRangeValues(fnMatch[2], fnMatch[3], cells, nextVisited, memo, evalState);
    if (values.length === 0) out = "0";
    else if (fn === "SUM") out = String(values.reduce((a, b) => a + b, 0));
    else if (fn === "AVG") out = (values.reduce((a, b) => a + b, 0) / values.length).toFixed(2);
    else if (fn === "MIN") out = String(Math.min(...values));
    else if (fn === "MAX") out = String(Math.max(...values));
    memo.set(cellKey, out);
    return out;
  }

  const binMatch = /^=([A-Z]+\d+|\d+(?:\.\d+)?)\s*([+\-*/])\s*([A-Z]+\d+|\d+(?:\.\d+)?)$/i.exec(
    text,
  );
  if (binMatch && binMatch[1] && binMatch[2] && binMatch[3]) {
    const resolveOperand = (op: string): number => {
      if (/^[A-Z]+\d+$/i.test(op)) {
        return Number(evaluateSheetCell(op.toUpperCase(), cells, nextVisited, memo, evalState));
      }
      return Number(op);
    };
    const left = resolveOperand(binMatch[1]);
    const right = resolveOperand(binMatch[3]);
    if (!Number.isFinite(left) || !Number.isFinite(right)) {
      out = "#ERR";
    } else {
      switch (binMatch[2]) {
        case "+":
          out = String(left + right);
          break;
        case "-":
          out = String(left - right);
          break;
        case "*":
          out = String(left * right);
          break;
        case "/":
          out = right === 0 ? "#DIV/0" : String(left / right);
          break;
      }
    }
  }

  memo.set(cellKey, out);
  return out;
}

function RichArtifactPreview({
  artifact,
  showFormulas,
  onToggleFormulas,
}: {
  artifact: RichArtifactRecord;
  showFormulas: boolean;
  onToggleFormulas: () => void;
}) {
  const content = artifact.content ?? {};

  if (artifact.kind === "doc") {
    const markdown =
      typeof content.markdown === "string"
        ? content.markdown
        : typeof content.body === "string"
          ? content.body
          : JSON.stringify(content, null, 2);
    return (
      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
        <div className="mb-2 font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
          Markdown Document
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
    return (
      <div className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ImageIcon className="h-4 w-4 shrink-0 text-[var(--k-accent)]" aria-hidden="true" />
            <span className="truncate text-[13.5px] font-medium text-[var(--k-text)]">
              {filename}
            </span>
          </div>
          <Badge tone="neutral">{mime}</Badge>
        </div>
        {caption && (
          <p className="mt-2 mb-0 text-[12.5px] text-[var(--k-text-secondary)]">{caption}</p>
        )}
        <div className="mt-2 flex flex-wrap gap-3 font-mono text-[11px] text-[var(--k-text-muted)]">
          {artifact.byte_size !== null && <span>{artifact.byte_size} bytes</span>}
          {artifact.sha256 && <span>sha256: {artifact.sha256.slice(0, 12)}…</span>}
          {artifact.r2_key && <span className="truncate">r2: {artifact.r2_key}</span>}
        </div>
      </div>
    );
  }

  // Sheet kind
  const cells =
    content.cells && typeof content.cells === "object" && !Array.isArray(content.cells)
      ? (content.cells as Record<string, unknown>)
      : {};
  const computedCells =
    content.computed_cells &&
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
                    : serverComputed !== undefined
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
  const [replyBody, setReplyBody] = useState("");
  const [replyTaskId, setReplyTaskId] = useState("");
  const [replying, setReplying] = useState(false);
  const [summarizing, setSummarizing] = useState(false);

  // Module 4: Share & Export
  const [shareLoading, setShareLoading] = useState(false);
  const [shareDisabled, setShareDisabled] = useState(false);
  const [shareError, setShareError] = useState<string | null>(null);
  const [shareArtifactId, setShareArtifactId] = useState<string>("");
  const [shares, setShares] = useState<ExternalShareRecord[]>([]);
  const [shareTtl, setShareTtl] = useState("86400");
  const [sharePassword, setSharePassword] = useState("");
  const [shareAllowExport, setShareAllowExport] = useState(true);
  const [creatingShare, setCreatingShare] = useState(false);
  const [latestCreatedShare, setLatestCreatedShare] = useState<ExternalShareRecord | null>(null);

  useEffect(() => {
    if (!selectedRoomId && rooms[0]?.id) {
      setSelectedRoomId(rooms[0].id);
    }
  }, [rooms, selectedRoomId]);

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
    setDocsLoading(true);
    setArtLoading(true);
    setThreadsLoading(true);
    setDocsError(null);
    setArtError(null);
    setThreadsError(null);

    const [docsRes, artsRes, thrRes] = await Promise.allSettled([
      listCollabDocs(orgId, selectedRoomId),
      listRichArtifacts(orgId, selectedRoomId),
      listThreads(orgId, selectedRoomId),
    ]);

    if (docsRes.status === "fulfilled") {
      setDocsDisabled(false);
      setDocs(docsRes.value.items);
      const firstDoc = docsRes.value.items[0] ?? null;
      if (firstDoc) {
        setActiveDoc(firstDoc);
        setEditorText(firstDoc.plain_text);
        await loadDocDetail(firstDoc.id);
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
        setShareArtifactId((prev) => prev || firstArt.id);
        await loadArtifactDetail(firstArt.id);
      } else {
        setActiveArtifact(null);
        setReviews([]);
        setComments([]);
      }
    } else if (isFeatureDisabledError(artsRes.reason)) {
      setArtDisabled(true);
      setArtifacts([]);
      setActiveArtifact(null);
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
    if (shareArtifactId) {
      void loadSharesForArtifact(shareArtifactId);
    }
  }, [loadSharesForArtifact, shareArtifactId]);

  const filteredArtifacts = useMemo(() => {
    if (kindFilter === "all") return artifacts;
    return artifacts.filter((a) => a.kind === kindFilter);
  }, [artifacts, kindFilter]);

  const selectedShareArtifact = useMemo(
    () => artifacts.find((a) => a.id === shareArtifactId) ?? activeArtifact ?? artifacts[0] ?? null,
    [activeArtifact, artifacts, shareArtifactId],
  );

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
    try {
      const updated = await syncCollabDoc(orgId, selectedRoomId, activeDoc.id, {
        replace_text: editorText,
        previous_length: activeDoc.plain_text.length,
      });
      setActiveDoc(updated);
      setEditorText(updated.plain_text);
      setDocs((prev) => prev.map((d) => (d.id === updated.id ? updated : d)));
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
        color: "#2de2c4",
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
    try {
      const restored = await restoreDocVersion(orgId, selectedRoomId, activeDoc.id, version);
      setActiveDoc(restored);
      setEditorText(restored.plain_text);
      setDocs((prev) => prev.map((d) => (d.id === restored.id ? restored : d)));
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
      setShareArtifactId((prev) => prev || created.id);
      setNewArtTitle("");
      setNewArtBody("");
      setNewArtPath("");
      setNewArtPrUrl("");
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
        setReviews((prev) => [res.review!, ...prev]);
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
    try {
      await navigator.clipboard?.writeText(sharePath);
      pushToast({ tone: "success", title: "Share path copied" });
    } catch {
      pushToast({ tone: "info", title: sharePath });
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
    <div translate="no" className="notranslate min-w-0 max-w-full p-4 sm:p-6">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--k-text)]">
            Collaboration & Rich Artifacts
          </h1>
          <p className="mt-0.5 text-[13px] text-[var(--k-text-muted)]">
            Co-edit CRDT documents with live human/agent cursors, review 6 rich artifact formats,
            summarize room threads, and issue expiring external shares.
          </p>
        </div>

        <div className="w-full sm:w-auto sm:min-w-[220px]">
          <label
            htmlFor="w3-room-select"
            className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
          >
            Target Room
          </label>
          <select
            id="w3-room-select"
            value={selectedRoomId}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            disabled={rooms.length === 0}
            className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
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
        className="mt-5 flex flex-wrap gap-2 border-b border-[var(--k-border)] pb-3"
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
              className={`inline-flex items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors ${
                selected
                  ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                  : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)] hover:border-[var(--k-border-strong)] hover:text-[var(--k-text)]"
              }`}
            >
              {tab.id === "doc" && <FileText className="h-4 w-4" aria-hidden="true" />}
              {tab.id === "artifacts" && <Layers className="h-4 w-4" aria-hidden="true" />}
              {tab.id === "threads" && <MessageSquare className="h-4 w-4" aria-hidden="true" />}
              {tab.id === "share" && <Share2 className="h-4 w-4" aria-hidden="true" />}
              <span>{tab.label}</span>
            </button>
          );
        })}
      </div>

      {/* Panel 1: Live Doc (CRDT) */}
      {activeTab === "doc" && (
        <section
          id="w3-panel-doc"
          role="tabpanel"
          aria-labelledby="w3-tab-doc"
          className="mt-5 space-y-5"
        >
          {docsDisabled ? (
            <FeatureDisabledBanner moduleLabel="Real-Time CRDT Collaboration" />
          ) : (
            <>
              <form
                onSubmit={(e) => void handleCreateDoc(e)}
                className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5"
              >
                <h2 className="text-[16px] font-semibold text-[var(--k-text)]">
                  New Collaborative Document
                </h2>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label
                      htmlFor="w3-doc-title"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Document Title
                    </label>
                    <input
                      id="w3-doc-title"
                      type="text"
                      value={newDocTitle}
                      onChange={(e) => setNewDocTitle(e.target.value)}
                      placeholder="Architecture RFC"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="w3-doc-initial"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Initial Content
                    </label>
                    <input
                      id="w3-doc-initial"
                      type="text"
                      value={newDocInitial}
                      onChange={(e) => setNewDocInitial(e.target.value)}
                      placeholder="Shared specification outline..."
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    type="submit"
                    disabled={!selectedRoomId || !newDocTitle.trim() || creatingDoc}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {creatingDoc ? "Creating…" : "Create Live Doc"}
                  </button>
                </div>
              </form>

              {docsError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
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
                  description="Create a Yjs CRDT document above to co-edit in real time with room agents."
                />
              ) : (
                <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                  <div className="min-w-0 space-y-4 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5 lg:col-span-8">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <label
                          htmlFor="w3-doc-select"
                          className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                        >
                          Active Document
                        </label>
                        <select
                          id="w3-doc-select"
                          value={activeDoc.id}
                          onChange={(e) => void loadDocDetail(e.target.value)}
                          className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13.5px] font-semibold text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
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
                        <span className="font-mono text-[11px] text-[var(--k-text-muted)] uppercase">
                          Live Awareness Cursors ({activeDoc.cursors.length})
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleBroadcastCursor()}
                          className="rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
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
                          activeDoc.cursors.map((cursor) => (
                            <div
                              key={`${cursor.actor_type}-${cursor.actor_id}`}
                              className="inline-flex items-center gap-2 rounded-full border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1 text-[12px]"
                            >
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: cursor.color }}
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
                        className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                      >
                        CRDT Document Content
                      </label>
                      <textarea
                        id="w3-doc-editor"
                        rows={8}
                        value={editorText}
                        onChange={(e) => setEditorText(e.target.value)}
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[13px] leading-relaxed text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[11px] text-[var(--k-text-muted)]">
                        Updated {activeDoc.updated_at}
                      </span>
                      <button
                        type="button"
                        disabled={syncingDoc}
                        onClick={() => void handleSyncDoc()}
                        className="inline-flex items-center gap-2 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                      >
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        {syncingDoc ? "Syncing…" : "Save / Sync Update"}
                      </button>
                    </div>
                  </div>

                  {/* Version History */}
                  <div className="min-w-0 space-y-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5 lg:col-span-4">
                    <h3 className="font-mono text-[11.5px] tracking-wider text-[var(--k-text-muted)] uppercase">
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
                            className="rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-3"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5">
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
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                              >
                                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                                Restore
                              </button>
                            </div>
                            <p className="mt-1.5 mb-0 line-clamp-2 font-mono text-[11.5px] text-[var(--k-text-secondary)]">
                              {snap.plain_text || "(empty)"}
                            </p>
                            <div className="mt-1 font-mono text-[10.5px] text-[var(--k-text-muted)]">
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

      {/* Panel 2: Rich Artifacts & Review */}
      {activeTab === "artifacts" && (
        <section
          id="w3-panel-artifacts"
          role="tabpanel"
          aria-labelledby="w3-tab-artifacts"
          className="mt-5 space-y-5"
        >
          {artDisabled ? (
            <FeatureDisabledBanner moduleLabel="Rich Artifacts & Review Workflow" />
          ) : (
            <>
              <form
                onSubmit={(e) => void handleCreateArtifact(e)}
                className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5"
              >
                <h2 className="text-[16px] font-semibold text-[var(--k-text)]">
                  Create Rich Artifact
                </h2>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div>
                    <label
                      htmlFor="w3-art-kind"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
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

                  <div className="md:col-span-2">
                    <label
                      htmlFor="w3-art-title"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Artifact Title
                    </label>
                    <input
                      id="w3-art-title"
                      type="text"
                      value={newArtTitle}
                      onChange={(e) => setNewArtTitle(e.target.value)}
                      placeholder="Release Readiness Checklist"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>

                  {(newArtKind === "code" || newArtKind === "media") && (
                    <div>
                      <label
                        htmlFor="w3-art-filepath"
                        className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                      >
                        {newArtKind === "code" ? "File Path" : "Filename"}
                      </label>
                      <input
                        id="w3-art-filepath"
                        type="text"
                        value={newArtPath}
                        onChange={(e) => setNewArtPath(e.target.value)}
                        placeholder={
                          newArtKind === "code" ? "src/worker.ts" : "topology-diagram.png"
                        }
                        className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                      />
                    </div>
                  )}

                  {newArtKind === "code" && (
                    <div className="md:col-span-2">
                      <label
                        htmlFor="w3-art-pr-url"
                        className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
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
                    <div className="md:col-span-2">
                      <label
                        htmlFor="w3-art-mime"
                        className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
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

                  <div className="md:col-span-3">
                    <label
                      htmlFor="w3-art-body"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Artifact Content / Diff / JSON Payload
                    </label>
                    <textarea
                      id="w3-art-body"
                      rows={2}
                      value={newArtBody}
                      onChange={(e) => setNewArtBody(e.target.value)}
                      placeholder="Optional markdown, unified diff, or structured JSON..."
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] p-3 font-mono text-[12.5px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    type="submit"
                    disabled={!selectedRoomId || !newArtTitle.trim() || creatingArt}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {creatingArt ? "Creating…" : "Create Artifact"}
                  </button>
                </div>
              </form>

              {/* Kind Filter Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setKindFilter("all")}
                    className={`rounded-lg border px-3 py-1.5 font-mono text-[11.5px] ${
                      kindFilter === "all"
                        ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                        : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)]"
                    }`}
                  >
                    All ({artifacts.length})
                  </button>
                  {ARTIFACT_KINDS.map((k) => (
                    <button
                      key={k.id}
                      type="button"
                      onClick={() => setKindFilter(k.id)}
                      className={`rounded-lg border px-3 py-1.5 font-mono text-[11.5px] ${
                        kindFilter === k.id
                          ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                          : "border-[var(--k-border)] bg-[var(--k-surface)] text-[var(--k-text-secondary)]"
                      }`}
                    >
                      {k.label}
                    </button>
                  ))}
                </div>
              </div>

              {artError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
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
                  description="Create a doc, board, code diff, canvas, media, or sheet artifact above."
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
                            void loadArtifactDetail(art.id);
                          }}
                          className={`flex w-full flex-col gap-1.5 rounded-2xl border p-3.5 text-left transition-colors ${
                            isSelected
                              ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]"
                              : "border-[var(--k-border)] bg-[var(--k-surface)] hover:border-[var(--k-border-strong)]"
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
                    <div className="min-w-0 space-y-4 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5 lg:col-span-8">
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
                        showFormulas={showFormulas}
                        onToggleFormulas={() => setShowFormulas((v) => !v)}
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
                            disabled={reviewing}
                            onClick={() => void handleReviewAction("submit_review")}
                            className="rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)] disabled:opacity-50"
                          >
                            Submit for Review
                          </button>
                          <button
                            type="button"
                            disabled={reviewing}
                            onClick={() => void handleReviewAction("request_changes")}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[#fbbf2444] bg-[var(--k-warning-soft)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-warning)] hover:opacity-90 disabled:opacity-50"
                          >
                            <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                            Request Changes
                          </button>
                          <button
                            type="button"
                            disabled={reviewing}
                            onClick={() => void handleReviewAction("approve")}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={reviewing}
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

      {/* Panel 3: Threads */}
      {activeTab === "threads" && (
        <section
          id="w3-panel-threads"
          role="tabpanel"
          aria-labelledby="w3-tab-threads"
          className="mt-5 space-y-5"
        >
          {threadsDisabled ? (
            <FeatureDisabledBanner moduleLabel="Message Threads & Summarization" />
          ) : (
            <>
              <form
                onSubmit={(e) => void handleCreateThread(e)}
                className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5"
              >
                <h2 className="text-[16px] font-semibold text-[var(--k-text)]">
                  Start Discussion Thread
                </h2>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <label
                      htmlFor="w3-thread-title"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Thread Title
                    </label>
                    <input
                      id="w3-thread-title"
                      type="text"
                      value={newThreadTitle}
                      onChange={(e) => setNewThreadTitle(e.target.value)}
                      placeholder="Rollout checklist & CRDT edge cases"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="w3-thread-task-id"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Linked Task ID (optional)
                    </label>
                    <input
                      id="w3-thread-task-id"
                      type="text"
                      value={newThreadTaskId}
                      onChange={(e) => setNewThreadTaskId(e.target.value)}
                      placeholder="tsk_placeholder_01"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 font-mono text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                  <div className="md:col-span-2">
                    <label
                      htmlFor="w3-thread-initial-msg"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Opening Message (optional)
                    </label>
                    <input
                      id="w3-thread-initial-msg"
                      type="text"
                      value={newThreadMsg}
                      onChange={(e) => setNewThreadMsg(e.target.value)}
                      placeholder="Kick off review on PR #42 and linked migration tasks."
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    type="submit"
                    disabled={!selectedRoomId || !newThreadTitle.trim() || creatingThread}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {creatingThread ? "Creating…" : "Create Thread"}
                  </button>
                </div>
              </form>

              {threadsError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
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
                  description="Start a threaded discussion above to coordinate tasks and summarize decisions."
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
                          className={`flex w-full flex-col gap-1.5 rounded-2xl border p-3.5 text-left transition-colors ${
                            selected
                              ? "border-[var(--k-accent-border)] bg-[var(--k-accent-soft)]"
                              : "border-[var(--k-border)] bg-[var(--k-surface)] hover:border-[var(--k-border-strong)]"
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
                    <div className="min-w-0 space-y-4 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5 lg:col-span-8">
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
                              placeholder="tsk_placeholder_02"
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
          className="mt-5 space-y-5"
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
              <div className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5">
                <div className="flex flex-wrap items-end justify-between gap-4">
                  <div className="min-w-0 flex-1 sm:max-w-sm">
                    <label
                      htmlFor="w3-share-artifact-select"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Target Artifact
                    </label>
                    <select
                      id="w3-share-artifact-select"
                      value={selectedShareArtifact.id}
                      onChange={(e) => setShareArtifactId(e.target.value)}
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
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
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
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

              {/* Create Share Form */}
              <form
                onSubmit={(e) => void handleCreateShare(e)}
                className="rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4 sm:p-5"
              >
                <h2 className="text-[16px] font-semibold text-[var(--k-text)]">
                  Create Expiring External Share
                </h2>
                <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                  <div>
                    <label
                      htmlFor="w3-share-ttl"
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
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
                      className="mb-1 block font-mono text-[11px] text-[var(--k-text-muted)] uppercase"
                    >
                      Password (optional)
                    </label>
                    <input
                      id="w3-share-password"
                      type="password"
                      value={sharePassword}
                      onChange={(e) => setSharePassword(e.target.value)}
                      placeholder="Optional access passphrase"
                      className="w-full rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-2 text-[13px] text-[var(--k-text)] outline-none focus:border-[var(--k-accent)]"
                    />
                  </div>

                  <div className="flex items-end pb-1.5">
                    <label
                      htmlFor="w3-share-allow-export"
                      className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-[var(--k-text)]"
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
                </div>

                <div className="mt-3 flex justify-end">
                  <button
                    type="submit"
                    disabled={creatingShare}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--k-accent)] px-4 py-2 text-[13px] font-semibold text-[var(--k-accent-fg)] hover:opacity-90 disabled:opacity-50"
                  >
                    <Share2 className="h-4 w-4" aria-hidden="true" />
                    {creatingShare ? "Generating…" : "Create Share Link"}
                  </button>
                </div>
              </form>

              {latestCreatedShare?.share_path && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-accent-border)] bg-[var(--k-accent-soft)] px-4 py-3"
                >
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--k-text)]">
                      Share link ready (shown once)
                    </div>
                    <div className="mt-0.5 break-all font-mono text-[12px] text-[var(--k-accent)]">
                      {latestCreatedShare.share_path}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copySharePath(latestCreatedShare.share_path!)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-accent-border)] bg-[var(--k-surface)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--k-text)]"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Copy Share Path
                  </button>
                </div>
              )}

              {shareError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-4 py-2.5 text-[13px] text-[var(--k-danger)]"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{shareError}</span>
                </div>
              )}

              {shareLoading ? (
                <SkeletonRows rows={2} />
              ) : shares.length === 0 ? (
                <EmptyState
                  title="No external shares yet"
                  description="Create an expiring share link above to grant read-only access outside the workspace."
                />
              ) : (
                <div className="space-y-3">
                  {shares.map((shr) => (
                    <div
                      key={shr.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--k-border)] bg-[var(--k-surface)] p-4"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[12.5px] font-semibold text-[var(--k-text)]">
                            {shr.id}
                          </span>
                          <Badge tone={shr.revoked_at ? "danger" : "success"}>
                            {shr.revoked_at ? "Revoked" : "Active"}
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
                          {shr.share_path && <span className="break-all">{shr.share_path}</span>}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {shr.share_path && (
                          <button
                            type="button"
                            onClick={() => void copySharePath(shr.share_path!)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--k-border-strong)] bg-[var(--k-bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-text)] hover:border-[var(--k-accent)]"
                          >
                            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                            Copy
                          </button>
                        )}
                        {!shr.revoked_at && (
                          <button
                            type="button"
                            onClick={() => void handleRevokeShare(shr.id)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-[#f8717144] bg-[var(--k-danger-soft)] px-3 py-1.5 text-[12px] font-medium text-[var(--k-danger)] hover:opacity-90"
                          >
                            <ShieldOff className="h-3.5 w-3.5" aria-hidden="true" />
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

export default W3CollabPage;
