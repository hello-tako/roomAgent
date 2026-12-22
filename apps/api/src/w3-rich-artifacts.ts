import { createId, isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { assertEntitlement, planLimitResponse } from "./entitlements";
import { limitedBody } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { assertSafeWebhookUrl } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const ARTIFACT_KINDS = new Set(["doc", "board", "code", "canvas", "media", "sheet"]);
const REVIEW_STATUSES = new Set([
  "draft",
  "in_review",
  "changes_requested",
  "approved",
  "published",
]);
const REVIEW_ACTIONS = new Set(["submit_review", "request_changes", "approve", "publish"]);
const ANCHOR_KINDS = new Set(["line", "region", "cell", "pin"]);
const ALLOWED_MEDIA_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "audio/mpeg",
  "audio/wav",
  "video/mp4",
  "video/webm",
  "text/plain",
  "text/markdown",
  "application/pdf",
  "application/json",
  "text/csv",
]);

const DOC_ID_RE = /^doc_[0-9a-f]{32}$/;
const COMMENT_ID_RE = /^cmt_[0-9a-f]{32}$/;
const CELL_REF_RE = /^([A-Za-z]+)([1-9]\d*)$/;
const RANGE_RE = /^([A-Za-z]+)([1-9]\d*):([A-Za-z]+)([1-9]\d*)$/;
const NUMERIC_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const LITERAL_NUMBER_PREFIX_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/;

const MAX_TITLE_CHARS = 200;
const MAX_CONTENT_JSON_BYTES = 262_144;
const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_SHEET_RANGE_CELLS = 10_000;
const MAX_FORMULA_DEPTH = 32;

type ArtifactKind = "doc" | "board" | "code" | "canvas" | "media" | "sheet";
type ReviewStatus = "draft" | "in_review" | "changes_requested" | "approved" | "published";
type ReviewAction = "submit_review" | "request_changes" | "approve" | "publish";
type AnchorKind = "line" | "region" | "cell" | "pin";

interface RichArtifactRow {
  id: string;
  org_id: string;
  room_id: string;
  kind: ArtifactKind;
  title: string;
  doc_id: string | null;
  content_json: string;
  r2_key: string | null;
  mime_type: string | null;
  byte_size: number | null;
  sha256: string | null;
  linked_pr_url: string | null;
  review_status: ReviewStatus;
  current_version: number;
  created_by_type: "human" | "employee";
  created_by_id: string;
  created_at: string;
  updated_at: string;
}

interface ArtifactReviewRow {
  id: string;
  artifact_id: string;
  org_id: string;
  room_id: string;
  version: number;
  action: ReviewAction;
  from_status: string;
  to_status: string;
  reviewer_type: "human" | "employee";
  reviewer_id: string;
  note: string | null;
  created_at: string;
}

interface ArtifactCommentRow {
  id: string;
  artifact_id: string;
  org_id: string;
  room_id: string;
  anchor_kind: AnchorKind;
  anchor_ref: string;
  body: string;
  resolved: number;
  resolved_by: string | null;
  resolved_at: string | null;
  author_type: "human" | "employee";
  author_id: string;
  created_at: string;
  updated_at: string;
}

function makeCommentId(): string {
  return `cmt_${crypto.randomUUID().replaceAll("-", "")}`;
}

async function limitedBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const trimmed = declared.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const len = Number(trimmed);
    if (!Number.isSafeInteger(len) || len > maxBytes) return null;
  }
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      pieces.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore if stream reader is already released.
    }
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const piece of pieces) {
    all.set(piece, offset);
    offset += piece.byteLength;
  }
  return all;
}

function validateContentLength(c: Ctx, maxBytes: number): Response | null {
  const declared = c.req.header("content-length");
  if (declared === undefined) return null;
  const trimmed = declared.trim();
  if (!/^\d+$/.test(trimmed)) {
    return jsonErr(
      c,
      400,
      "INVALID_INPUT",
      "Content-Length header must be a non-negative integer.",
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed > maxBytes) {
    return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Media exceeds 10 MB limit.");
  }
  return null;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 500,
  code: string,
  message: string,
) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function colToIndex(col: string): number {
  let n = 0;
  const upper = col.toUpperCase();
  for (let i = 0; i < upper.length; i += 1) {
    n = n * 26 + (upper.charCodeAt(i) - 64);
  }
  return n;
}

function indexToCol(n: number): string {
  let s = "";
  let cur = n;
  while (cur > 0) {
    const rem = (cur - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    cur = Math.floor((cur - 1) / 26);
  }
  return s;
}

function normalizeCellMap(cells: Record<string, string | number>): Map<string, string | number> {
  const map = new Map<string, string | number>();
  for (const [k, v] of Object.entries(cells)) {
    map.set(k.trim().toUpperCase(), v);
  }
  return map;
}

function expandRangeKeys(rangeExpr: string): string[] | null {
  const match = RANGE_RE.exec(rangeExpr.trim());
  if (!match) return null;
  const c1 = colToIndex(match[1]!);
  const r1 = Number(match[2]!);
  const c2 = colToIndex(match[3]!);
  const r2 = Number(match[4]!);
  const minC = Math.min(c1, c2);
  const maxC = Math.max(c1, c2);
  const minR = Math.min(r1, r2);
  const maxR = Math.max(r1, r2);
  const count = (maxC - minC + 1) * (maxR - minR + 1);
  if (!Number.isSafeInteger(count) || count <= 0 || count > MAX_SHEET_RANGE_CELLS) {
    return null;
  }
  const keys: string[] = [];
  for (let c = minC; c <= maxC; c += 1) {
    const colName = indexToCol(c);
    for (let r = minR; r <= maxR; r += 1) {
      keys.push(`${colName}${r}`);
    }
  }
  return keys;
}

function splitTopLevelArgs(argsText: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < argsText.length; i += 1) {
    const ch = argsText[i]!;
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(argsText.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = argsText.slice(start).trim();
  if (tail.length > 0) args.push(tail);
  return args;
}

interface FormulaEvalContext {
  memo: Map<string, number | string>;
  steps: number;
  parseDepth: number;
}

const MAX_FORMULA_EVAL_STEPS = 10_000;
const MAX_FORMULA_PARSE_DEPTH = 32;

function createFormulaContext(): FormulaEvalContext {
  return { memo: new Map(), steps: 0, parseDepth: 0 };
}

function coerceScalarValue(raw: string | number): number | string {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : "#ERROR!";
  }
  const trimmed = raw.trim();
  if (trimmed !== "" && NUMERIC_STRING_RE.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : "#ERROR!";
  }
  return raw;
}

function evalFormulaInternal(
  expr: string,
  cellMap: Map<string, string | number>,
  visiting: Set<string>,
  depth: number,
  evalCtx: FormulaEvalContext,
): number | string {
  if (depth > MAX_FORMULA_DEPTH) return "#CYCLE!";
  evalCtx.steps += 1;
  if (evalCtx.steps > MAX_FORMULA_EVAL_STEPS) return "#LIMIT!";
  const trimmed = expr.trim();
  if (!trimmed.startsWith("=")) {
    if (trimmed === "") return "";
    if (NUMERIC_STRING_RE.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : "#ERROR!";
    }
    return expr;
  }

  const body = trimmed.slice(1).trim();
  if (!body) return "#ERROR!";

  const directRef = CELL_REF_RE.exec(body);
  if (directRef) {
    const key = body.toUpperCase();
    return resolveCellRaw(key, cellMap, visiting, depth, evalCtx);
  }

  const parser = new FormulaParser(body, cellMap, visiting, depth, evalCtx);
  return parser.evaluate();
}

function resolveCellRaw(
  key: string,
  cellMap: Map<string, string | number>,
  visiting: Set<string>,
  depth: number,
  evalCtx: FormulaEvalContext,
  countStep = true,
): number | string {
  if (visiting.has(key)) return "#CYCLE!";
  const cached = evalCtx.memo.get(key);
  if (cached !== undefined) return cached;

  if (countStep) {
    evalCtx.steps += 1;
    if (evalCtx.steps > MAX_FORMULA_EVAL_STEPS) return "#LIMIT!";
  }

  const raw = cellMap.get(key);
  if (raw === undefined) return 0;
  if (typeof raw === "number") {
    const val = coerceScalarValue(raw);
    evalCtx.memo.set(key, val);
    return val;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("=")) {
      visiting.add(key);
      try {
        const val = evalFormulaInternal(trimmed, cellMap, visiting, depth + 1, evalCtx);
        if (val !== "#CYCLE!" || depth === 0) {
          evalCtx.memo.set(key, val);
        }
        return val;
      } finally {
        visiting.delete(key);
      }
    }
    const val = coerceScalarValue(raw);
    evalCtx.memo.set(key, val);
    return val;
  }
  return "#ERROR!";
}

function resolveCellNumeric(
  key: string,
  cellMap: Map<string, string | number>,
  visiting: Set<string>,
  depth: number,
  evalCtx: FormulaEvalContext,
  skipEmptyStrings = false,
): { kind: "num"; value: number } | { kind: "skip" } | { kind: "err"; value: string } {
  const raw = cellMap.get(key);
  if (raw === undefined) {
    return skipEmptyStrings ? { kind: "skip" } : { kind: "num", value: 0 };
  }
  const resolved = resolveCellRaw(key, cellMap, visiting, depth, evalCtx);
  if (typeof resolved === "number") {
    return Number.isFinite(resolved)
      ? { kind: "num", value: resolved }
      : { kind: "err", value: "#ERROR!" };
  }
  if (resolved.startsWith("#")) {
    return { kind: "err", value: resolved };
  }
  const trimmed = resolved.trim();
  if (skipEmptyStrings && trimmed === "") {
    return { kind: "skip" };
  }
  if (trimmed !== "" && NUMERIC_STRING_RE.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? { kind: "num", value: n } : { kind: "err", value: "#ERROR!" };
  }
  return skipEmptyStrings ? { kind: "skip" } : { kind: "err", value: "#VALUE!" };
}

class FormulaParser {
  private pos = 0;

  constructor(
    private readonly src: string,
    private readonly cellMap: Map<string, string | number>,
    private readonly visiting: Set<string>,
    private readonly depth: number,
    private readonly evalCtx: FormulaEvalContext,
  ) {}

  evaluate(): number | string {
    try {
      const val = this.parseExpr();
      this.skipWs();
      if (this.pos !== this.src.length) return "#ERROR!";
      if (typeof val === "string") return val;
      return Number.isFinite(val) ? val : "#ERROR!";
    } catch (err) {
      if (err instanceof FormulaError) return err.code;
      return "#ERROR!";
    }
  }

  private skipWs(): void {
    while (this.pos < this.src.length && /\s/.test(this.src[this.pos]!)) {
      this.pos += 1;
    }
  }

  private parseExpr(): number {
    let left = this.parseTerm();
    while (true) {
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === "+" || ch === "-") {
        this.pos += 1;
        const right = this.parseTerm();
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  }

  private parseTerm(): number {
    let left = this.parseFactor();
    while (true) {
      this.skipWs();
      const ch = this.src[this.pos];
      if (ch === "*" || ch === "/") {
        this.pos += 1;
        const right = this.parseFactor();
        if (ch === "/") {
          if (right === 0) throw new FormulaError("#DIV/0!");
          left /= right;
        } else {
          left *= right;
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseFactor(): number {
    this.evalCtx.parseDepth += 1;
    if (this.evalCtx.parseDepth > MAX_FORMULA_PARSE_DEPTH) {
      throw new FormulaError("#ERROR!");
    }
    try {
      this.skipWs();
      if (this.pos >= this.src.length) throw new FormulaError("#ERROR!");

      const ch = this.src[this.pos]!;
      if (ch === "+") {
        this.pos += 1;
        return this.parseFactor();
      }
      if (ch === "-") {
        this.pos += 1;
        return -this.parseFactor();
      }
      if (ch === "(") {
        this.pos += 1;
        const val = this.parseExpr();
        this.skipWs();
        if (this.src[this.pos] !== ")") throw new FormulaError("#ERROR!");
        this.pos += 1;
        return val;
      }

      if (/[0-9.]/.test(ch)) {
        const match = LITERAL_NUMBER_PREFIX_RE.exec(this.src.slice(this.pos));
        if (!match) throw new FormulaError("#ERROR!");
        this.pos += match[0].length;
        const num = Number(match[0]);
        if (!Number.isFinite(num)) throw new FormulaError("#ERROR!");
        return num;
      }

      if (/[A-Za-z]/.test(ch)) {
        const start = this.pos;
        while (this.pos < this.src.length && /[A-Za-z0-9]/.test(this.src[this.pos]!)) {
          this.pos += 1;
        }
        const ident = this.src.slice(start, this.pos).toUpperCase();
        this.skipWs();

        if (this.src[this.pos] === "(") {
          const argStart = this.pos + 1;
          let depth = 1;
          let cur = argStart;
          while (cur < this.src.length && depth > 0) {
            if (this.src[cur] === "(") depth += 1;
            else if (this.src[cur] === ")") depth -= 1;
            cur += 1;
          }
          if (depth !== 0) throw new FormulaError("#ERROR!");
          const argsBody = this.src.slice(argStart, cur - 1);
          this.pos = cur;
          return this.evalFunction(ident, argsBody);
        }

        if (!CELL_REF_RE.test(ident)) throw new FormulaError("#NAME?");
        const res = resolveCellNumeric(
          ident,
          this.cellMap,
          this.visiting,
          this.depth,
          this.evalCtx,
          false,
        );
        if (res.kind === "err") throw new FormulaError(res.value);
        return res.kind === "num" ? res.value : 0;
      }

      throw new FormulaError("#ERROR!");
    } finally {
      this.evalCtx.parseDepth -= 1;
    }
  }

  private evalFunction(fnName: string, argsBody: string): number {
    if (!["SUM", "AVG", "AVERAGE", "MIN", "MAX", "COUNT"].includes(fnName)) {
      throw new FormulaError("#NAME?");
    }
    const rawArgs = splitTopLevelArgs(argsBody);
    const nums: number[] = [];

    for (const arg of rawArgs) {
      if (!arg) continue;
      if (RANGE_RE.test(arg)) {
        const keys = expandRangeKeys(arg);
        if (!keys) throw new FormulaError("#REF!");
        for (const k of keys) {
          const res = resolveCellNumeric(
            k,
            this.cellMap,
            this.visiting,
            this.depth,
            this.evalCtx,
            true,
          );
          if (res.kind === "err") throw new FormulaError(res.value);
          if (res.kind === "num") nums.push(res.value);
        }
      } else if (CELL_REF_RE.test(arg)) {
        const res = resolveCellNumeric(
          arg.toUpperCase(),
          this.cellMap,
          this.visiting,
          this.depth,
          this.evalCtx,
          true,
        );
        if (res.kind === "err") throw new FormulaError(res.value);
        if (res.kind === "num") nums.push(res.value);
      } else {
        const sub = new FormulaParser(arg, this.cellMap, this.visiting, this.depth, this.evalCtx);
        const val = sub.evaluate();
        if (typeof val === "string") throw new FormulaError(val);
        nums.push(val);
      }
    }

    if (fnName === "COUNT") return nums.length;
    if (nums.length === 0) return 0;
    if (fnName === "SUM") return nums.reduce((acc, v) => acc + v, 0);
    if (fnName === "AVG" || fnName === "AVERAGE") {
      return nums.reduce((acc, v) => acc + v, 0) / nums.length;
    }
    if (fnName === "MIN") return Math.min(...nums);
    return Math.max(...nums);
  }
}

class FormulaError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Pure deterministic spreadsheet formula evaluator supporting =SUM(A1:B2), =AVG(...),
 * =MIN(...), =MAX(...), =COUNT(...), arithmetic, and cell references without eval/Function.
 */
export function evaluateSheetFormula(
  expr: string,
  cells: Record<string, string | number>,
  evalCtx: FormulaEvalContext = createFormulaContext(),
  targetCellKey?: string,
): number | string {
  if (typeof expr !== "string") return "#ERROR!";
  const cellMap = normalizeCellMap(cells ?? {});
  const visiting = new Set<string>();
  if (typeof targetCellKey === "string" && targetCellKey.trim()) {
    visiting.add(targetCellKey.trim().toUpperCase());
  }
  return evalFormulaInternal(expr, cellMap, visiting, 0, evalCtx);
}

function computeSheetContent(contentObj: Record<string, unknown>):
  | {
      ok: true;
      content: Record<string, unknown>;
      computedCells: Record<string, string | number>;
    }
  | { ok: false; message: string } {
  const rawCells = contentObj.cells;
  if (
    rawCells !== undefined &&
    (typeof rawCells !== "object" || rawCells === null || Array.isArray(rawCells))
  ) {
    return { ok: false, message: "sheet content.cells must be an object map." };
  }
  const normalizedCells: Record<string, string | number> = {};
  const cellMap = new Map<string, string | number>();
  if (rawCells) {
    for (const [key, val] of Object.entries(rawCells as Record<string, unknown>)) {
      if (typeof val !== "string" && (typeof val !== "number" || !Number.isFinite(val))) {
        return {
          ok: false,
          message: `Cell '${key}' value must be a finite number or string.`,
        };
      }
      const normKey = key.trim().toUpperCase();
      normalizedCells[normKey] = val;
      cellMap.set(normKey, val);
    }
  }
  const evalCtx = createFormulaContext();
  const computedCells: Record<string, string | number> = {};
  for (const key of cellMap.keys()) {
    computedCells[key] = resolveCellRaw(key, cellMap, new Set<string>(), 0, evalCtx, false);
  }
  return {
    ok: true,
    content: {
      ...contentObj,
      cells: normalizedCells,
      computed_cells: computedCells,
    },
    computedCells,
  };
}

function redactJsonValue(val: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (typeof val === "string") return redactSecrets(val);
  if (Array.isArray(val)) return val.map((item) => redactJsonValue(item, depth + 1));
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[redactSecrets(k)] = redactJsonValue(v, depth + 1);
    }
    return out;
  }
  return val;
}

function serializeRedactedContentJson(obj: Record<string, unknown>): string {
  const sanitized = redactJsonValue(obj) as Record<string, unknown>;
  const serialized = JSON.stringify(sanitized);
  const redacted = redactSecrets(serialized);
  if (redacted === serialized) return serialized;
  try {
    const parsed: unknown = JSON.parse(redacted);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return redacted;
    }
  } catch {
    // Fallback to value-redacted JSON if regex across JSON delimiters altered syntax.
  }
  return serialized;
}

function parseContentObject(
  body: Record<string, unknown>,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  const raw = body.content !== undefined ? body.content : body.content_json;
  if (raw === undefined || raw === null) {
    return { ok: true, value: {} };
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, message: "content_json must decode to a JSON object." };
      }
      return { ok: true, value: parsed as Record<string, unknown> };
    } catch {
      return { ok: false, message: "content_json is not valid JSON." };
    }
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ok: true, value: raw as Record<string, unknown> };
  }
  return { ok: false, message: "content must be a JSON object." };
}

function serializeArtifact(row: RichArtifactRow) {
  let content: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.content_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      content = parsed as Record<string, unknown>;
    }
  } catch {
    content = {};
  }
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    kind: row.kind,
    title: row.title,
    doc_id: row.doc_id,
    content,
    ...(row.kind === "sheet"
      ? { computed_cells: (content.computed_cells as Record<string, unknown> | undefined) ?? {} }
      : {}),
    r2_key: row.r2_key,
    mime_type: row.mime_type,
    byte_size: row.byte_size,
    sha256: row.sha256,
    linked_pr_url: row.linked_pr_url,
    review_status: row.review_status,
    current_version: row.current_version,
    created_by_type: row.created_by_type,
    created_by_id: row.created_by_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function loadArtifact(
  db: D1Database,
  orgId: string,
  roomId: string,
  artifactId: string,
): Promise<RichArtifactRow | null> {
  if (!isId(artifactId, "art")) return null;
  return db
    .prepare(`SELECT * FROM w3_rich_artifacts WHERE id = ? AND org_id = ? AND room_id = ?`)
    .bind(artifactId, orgId, roomId)
    .first<RichArtifactRow>();
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function decodeBase64Strict(b64: string): Uint8Array | null {
  try {
    const cleaned = b64.trim();
    if (!cleaned) return null;
    const binary = atob(cleaned);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function resolveReviewTransition(
  currentStatus: ReviewStatus,
  action: ReviewAction,
): ReviewStatus | null {
  if (action === "submit_review") {
    return currentStatus === "draft" || currentStatus === "changes_requested" ? "in_review" : null;
  }
  if (action === "request_changes") {
    return currentStatus === "in_review" ? "changes_requested" : null;
  }
  if (action === "approve") {
    return currentStatus === "in_review" ? "approved" : null;
  }
  if (action === "publish") {
    return currentStatus === "approved" ? "published" : null;
  }
  return null;
}

/** Registers Wave W3 rich artifacts, media, sheet formulas, reviews, and anchored comments routes. */
export function registerW3RichArtifactRoutes(app: ApiApp): void {
  const artifactsFlag = requireUltraFlag("W3_RICH_ARTIFACTS_ENABLED");
  const reviewFlag = requireUltraFlag("W3_ARTIFACT_REVIEW_ENABLED");

  app.post("/orgs/:orgId/rooms/:roomId/collab/artifacts", artifactsFlag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    const kind = typeof body.kind === "string" ? body.kind.trim() : "";
    if (!ARTIFACT_KINDS.has(kind)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "kind must be one of doc, board, code, canvas, media, sheet.",
      );
    }

    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > MAX_TITLE_CHARS) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        `title must be between 1 and ${MAX_TITLE_CHARS} characters.`,
      );
    }
    if (redactSecrets(title) !== title) {
      return jsonErr(c, 400, "SECRET_DETECTED", "title must not contain secret credentials.");
    }

    let docId: string | null = null;
    if (body.doc_id !== undefined && body.doc_id !== null) {
      if (typeof body.doc_id !== "string" || !DOC_ID_RE.test(body.doc_id)) {
        return jsonErr(c, 400, "INVALID_INPUT", "doc_id must be a valid doc_ identifier.");
      }
      const docRow = await c.env.DB.prepare(
        `SELECT 1 AS ok FROM w3_collab_documents WHERE id = ? AND org_id = ? AND room_id = ?`,
      )
        .bind(body.doc_id, actor.orgId, actor.roomId)
        .first<{ ok: number }>();
      if (!docRow) {
        return jsonErr(c, 404, "NOT_FOUND", "Referenced collaborative document was not found.");
      }
      docId = body.doc_id;
    }

    let linkedPrUrl: string | null = null;
    if (body.linked_pr_url !== undefined && body.linked_pr_url !== null) {
      if (typeof body.linked_pr_url !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "linked_pr_url must be a string.");
      }
      const urlCheck = assertSafeWebhookUrl(body.linked_pr_url.trim());
      if (!urlCheck.ok) {
        return jsonErr(
          c,
          400,
          urlCheck.reason,
          "linked_pr_url must be a safe public https:// URL.",
        );
      }
      linkedPrUrl = urlCheck.url.toString();
    }

    const parsedContent = parseContentObject(body);
    if (!parsedContent.ok) {
      return jsonErr(c, 400, "INVALID_INPUT", parsedContent.message);
    }

    let finalContent = redactJsonValue(parsedContent.value) as Record<string, unknown>;
    if (kind === "sheet") {
      const evaluated = computeSheetContent(finalContent);
      if (!evaluated.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", evaluated.message);
      }
      finalContent = evaluated.content;
    }

    const contentJson = serializeRedactedContentJson(finalContent);
    if (new TextEncoder().encode(contentJson).length > MAX_CONTENT_JSON_BYTES) {
      return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Artifact content exceeds maximum size.");
    }

    const artifactId = createId("art");
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO w3_rich_artifacts (
         id, org_id, room_id, kind, title, doc_id, content_json,
         r2_key, mime_type, byte_size, sha256, linked_pr_url,
         review_status, current_version, created_by_type, created_by_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, 'draft', 1, ?, ?, ?, ?)`,
    )
      .bind(
        artifactId,
        actor.orgId,
        actor.roomId,
        kind,
        title,
        docId,
        contentJson,
        linkedPrUrl,
        actor.actorType,
        actor.actorId,
        nowIso,
        nowIso,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, "rich_artifact.created", artifactId);

    const created = await loadArtifact(c.env.DB, actor.orgId, actor.roomId, artifactId);
    return c.json({ artifact: created ? serializeArtifact(created) : null }, 201);
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/artifacts", artifactsFlag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const kindFilter = c.req.query("kind");
    const statusFilter = c.req.query("review_status");

    if (kindFilter !== undefined && !ARTIFACT_KINDS.has(kindFilter)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid kind filter.");
    }
    if (statusFilter !== undefined && !REVIEW_STATUSES.has(statusFilter)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid review_status filter.");
    }

    const conditions = ["org_id = ?", "room_id = ?"];
    const binds: Array<string | number> = [actor.orgId, actor.roomId];
    if (kindFilter !== undefined) {
      conditions.push("kind = ?");
      binds.push(kindFilter);
    }
    if (statusFilter !== undefined) {
      conditions.push("review_status = ?");
      binds.push(statusFilter);
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w3_rich_artifacts
       WHERE ${conditions.join(" AND ")}
       ORDER BY updated_at DESC, rowid DESC
       LIMIT 100`,
    )
      .bind(...binds)
      .all<RichArtifactRow>();

    return c.json({ artifacts: (results ?? []).map(serializeArtifact) });
  });

  app.get("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId", artifactsFlag, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const artifact = await loadArtifact(
      c.env.DB,
      actor.orgId,
      actor.roomId,
      c.req.param("artifactId"),
    );
    if (!artifact) {
      return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
    }

    const [reviewsRes, commentsRes, collabDocRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT * FROM w3_artifact_reviews
         WHERE artifact_id = ? AND org_id = ? AND room_id = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 200`,
      )
        .bind(artifact.id, actor.orgId, actor.roomId)
        .all<ArtifactReviewRow>(),
      c.env.DB.prepare(
        `SELECT * FROM w3_artifact_comments
         WHERE artifact_id = ? AND org_id = ? AND room_id = ?
         ORDER BY created_at ASC, rowid ASC
         LIMIT 200`,
      )
        .bind(artifact.id, actor.orgId, actor.roomId)
        .all<ArtifactCommentRow>(),
      artifact.doc_id
        ? c.env.DB.prepare(
            `SELECT plain_text FROM w3_collab_documents WHERE org_id = ? AND room_id = ? AND id = ?`,
          )
            .bind(actor.orgId, actor.roomId, artifact.doc_id)
            .first<{ plain_text: string }>()
        : Promise.resolve(null),
    ]);

    const serialized = serializeArtifact(artifact);
    const collabPlainText = collabDocRow ? collabDocRow.plain_text : null;
    const hydratedArtifact =
      collabPlainText !== null
        ? {
            ...serialized,
            collab_plain_text: collabPlainText,
            content:
              serialized.content.plain_text === undefined ||
              serialized.content.plain_text === null ||
              serialized.content.plain_text === ""
                ? { ...serialized.content, plain_text: collabPlainText }
                : serialized.content,
          }
        : serialized;

    return c.json({
      artifact: hydratedArtifact,
      ...(collabPlainText !== null ? { collab_plain_text: collabPlainText } : {}),
      reviews: reviewsRes.results ?? [],
      comments: commentsRes.results ?? [],
    });
  });

  app.put("/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId", artifactsFlag, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const existing = await loadArtifact(
      c.env.DB,
      actor.orgId,
      actor.roomId,
      c.req.param("artifactId"),
    );
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
    }

    if (existing.review_status === "published") {
      return jsonErr(
        c,
        409,
        "ARTIFACT_PUBLISHED",
        "Published artifacts cannot be edited directly.",
      );
    }

    const body = await readJsonObj(c);
    if (!body) {
      return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
    }

    let nextTitle = existing.title;
    if (body.title !== undefined) {
      const trimmed = typeof body.title === "string" ? body.title.trim() : "";
      if (!trimmed || trimmed.length > MAX_TITLE_CHARS) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          `title must be between 1 and ${MAX_TITLE_CHARS} characters.`,
        );
      }
      if (redactSecrets(trimmed) !== trimmed) {
        return jsonErr(c, 400, "SECRET_DETECTED", "title must not contain secret credentials.");
      }
      nextTitle = trimmed;
    }

    let nextLinkedPrUrl = existing.linked_pr_url;
    if (body.linked_pr_url !== undefined) {
      if (body.linked_pr_url === null) {
        nextLinkedPrUrl = null;
      } else if (typeof body.linked_pr_url !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "linked_pr_url must be a string or null.");
      } else {
        const urlCheck = assertSafeWebhookUrl(body.linked_pr_url.trim());
        if (!urlCheck.ok) {
          return jsonErr(
            c,
            400,
            urlCheck.reason,
            "linked_pr_url must be a safe public https:// URL.",
          );
        }
        nextLinkedPrUrl = urlCheck.url.toString();
      }
    }

    let nextContentJson = existing.content_json;
    if (body.content !== undefined || body.content_json !== undefined) {
      const parsedContent = parseContentObject(body);
      if (!parsedContent.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", parsedContent.message);
      }
      let nextObj = redactJsonValue(parsedContent.value) as Record<string, unknown>;
      if (existing.kind === "sheet") {
        const evaluated = computeSheetContent(nextObj);
        if (!evaluated.ok) {
          return jsonErr(c, 400, "INVALID_INPUT", evaluated.message);
        }
        nextObj = evaluated.content;
      }
      nextContentJson = serializeRedactedContentJson(nextObj);
      if (new TextEncoder().encode(nextContentJson).length > MAX_CONTENT_JSON_BYTES) {
        return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Artifact content exceeds maximum size.");
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w3_rich_artifacts
       SET title = ?,
           content_json = ?,
           linked_pr_url = ?,
           review_status = CASE WHEN review_status IN ('approved', 'in_review') THEN 'draft' ELSE review_status END,
           current_version = current_version + 1,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND review_status != 'published' AND current_version = ?
       RETURNING *`,
    )
      .bind(
        nextTitle,
        nextContentJson,
        nextLinkedPrUrl,
        nowIso,
        existing.id,
        actor.orgId,
        actor.roomId,
        existing.current_version,
      )
      .first<RichArtifactRow>();

    if (!updated) {
      return jsonErr(
        c,
        409,
        "VERSION_CONFLICT",
        "Artifact was published or updated concurrently; reload and retry.",
      );
    }

    await recordRoomActivity(c.env.DB, actor, "rich_artifact.updated", existing.id);
    return c.json({ artifact: serializeArtifact(updated) });
  });

  app.post(
    "/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/media",
    artifactsFlag,
    async (c) => {
      const actor = await w2RoomAccess(c, "room.message.send");
      if (actor instanceof Response) return actor;

      const existing = await loadArtifact(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        c.req.param("artifactId"),
      );
      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
      }
      if (existing.kind !== "media") {
        return jsonErr(
          c,
          400,
          "INVALID_ARTIFACT_KIND",
          "Media uploads are only allowed on artifacts of kind 'media'.",
        );
      }
      if (existing.review_status === "published") {
        return jsonErr(
          c,
          409,
          "ARTIFACT_PUBLISHED",
          "Published artifacts cannot be modified directly.",
        );
      }

      const rawContentType =
        (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      const isJsonUpload =
        rawContentType === "application/json" && c.req.header("x-kumiro-raw-media") !== "1";
      const maxB64Chars = Math.ceil((MAX_MEDIA_BYTES * 4) / 3) + 16;
      const maxJsonBytes = maxB64Chars + 4096;
      const contentLengthError = validateContentLength(
        c,
        isJsonUpload ? maxJsonBytes : MAX_MEDIA_BYTES,
      );
      if (contentLengthError) return contentLengthError;

      let mimeType: string;
      let bytes: Uint8Array;

      if (isJsonUpload) {
        const rawJson = await limitedBody(c.req.raw, maxJsonBytes);
        if (rawJson === null) {
          return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Media exceeds 10 MB limit.");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
        }
        const body = parsed as Record<string, unknown>;
        const candidateMime =
          typeof body.mime_type === "string"
            ? (body.mime_type.split(";")[0]?.trim().toLowerCase() ?? "")
            : "";
        if (!ALLOWED_MEDIA_MIMES.has(candidateMime)) {
          return jsonErr(c, 400, "INVALID_MEDIA_TYPE", "Media MIME type is not allowed.");
        }
        if (typeof body.data_b64 !== "string" || !body.data_b64.trim()) {
          return jsonErr(c, 400, "INVALID_INPUT", "data_b64 must be a non-empty base64 string.");
        }
        if (body.data_b64.length > maxB64Chars) {
          return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Media exceeds 10 MB limit.");
        }
        const decoded = decodeBase64Strict(body.data_b64);
        if (!decoded || decoded.byteLength === 0) {
          return jsonErr(c, 400, "INVALID_INPUT", "data_b64 is not valid non-empty base64.");
        }
        if (decoded.byteLength > MAX_MEDIA_BYTES) {
          return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Media exceeds 10 MB limit.");
        }
        mimeType = candidateMime;
        bytes = decoded;
      } else {
        if (!ALLOWED_MEDIA_MIMES.has(rawContentType)) {
          return jsonErr(c, 400, "INVALID_MEDIA_TYPE", "Media MIME type is not allowed.");
        }
        const rawBytes = await limitedBytes(c.req.raw, MAX_MEDIA_BYTES);
        if (rawBytes === null) {
          return jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Media exceeds 10 MB limit.");
        }
        bytes = rawBytes;
        if (bytes.byteLength === 0) {
          return jsonErr(c, 400, "INVALID_INPUT", "Media body must not be empty.");
        }
        mimeType = rawContentType;
      }

      const storageDelta = Math.max(0, bytes.byteLength - (existing.byte_size ?? 0));
      const storageCheck = await assertEntitlement(c.env, actor.orgId, {
        kind: "storage_bytes",
        bytes: storageDelta,
      });
      if (!storageCheck.ok) {
        return planLimitResponse(c, storageCheck.denial);
      }

      const sha256 = await sha256HexBytes(bytes);
      const r2Key = `w3-media/${actor.orgId}/${actor.roomId}/${existing.id}/${crypto.randomUUID().replaceAll("-", "")}`;

      await c.env.ARTIFACTS.put(r2Key, bytes, {
        httpMetadata: { contentType: mimeType },
        customMetadata: {
          sha256,
          org_id: actor.orgId,
          room_id: actor.roomId,
          artifact_id: existing.id,
        },
      });

      const nowIso = new Date().toISOString();
      let updated: RichArtifactRow | null;
      try {
        updated = await c.env.DB.prepare(
          `UPDATE w3_rich_artifacts
           SET r2_key = ?,
               mime_type = ?,
               byte_size = ?,
               sha256 = ?,
               review_status = CASE WHEN review_status IN ('approved', 'in_review') THEN 'draft' ELSE review_status END,
               current_version = current_version + 1,
               updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ? AND kind = 'media' AND review_status != 'published' AND current_version = ?
           RETURNING *`,
        )
          .bind(
            r2Key,
            mimeType,
            bytes.byteLength,
            sha256,
            nowIso,
            existing.id,
            actor.orgId,
            actor.roomId,
            existing.current_version,
          )
          .first<RichArtifactRow>();
      } catch (err) {
        await c.env.ARTIFACTS.delete(r2Key).catch(() => {});
        throw err;
      }
      if (!updated) {
        await c.env.ARTIFACTS.delete(r2Key).catch(() => {});
        const latest = await loadArtifact(c.env.DB, actor.orgId, actor.roomId, existing.id);
        if (latest && latest.review_status !== "published") {
          return jsonErr(
            c,
            409,
            "VERSION_CONFLICT",
            "Artifact was modified concurrently; reload and retry.",
          );
        }
        return jsonErr(
          c,
          409,
          "ARTIFACT_PUBLISHED",
          "Published artifacts cannot be modified directly.",
        );
      }

      if (existing.r2_key && existing.r2_key !== r2Key) {
        await c.env.ARTIFACTS.delete(existing.r2_key).catch(() => {});
      }

      await recordRoomActivity(c.env.DB, actor, "rich_artifact.media_uploaded", existing.id);
      return c.json({ artifact: updated ? serializeArtifact(updated) : null }, 201);
    },
  );

  app.get(
    "/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/media",
    artifactsFlag,
    async (c) => {
      const actor = await w2RoomAccess(c, "room.read");
      if (actor instanceof Response) return actor;

      const existing = await loadArtifact(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        c.req.param("artifactId"),
      );
      if (!existing || !existing.r2_key || !existing.mime_type) {
        return jsonErr(c, 404, "NOT_FOUND", "Artifact media was not found.");
      }

      const obj = await c.env.ARTIFACTS.get(existing.r2_key);
      if (!obj) {
        return jsonErr(c, 404, "NOT_FOUND", "Artifact media object was not found.");
      }

      c.header("content-type", existing.mime_type);
      c.header("x-content-type-options", "nosniff");
      c.header("cache-control", "private, no-store");
      if (
        !existing.mime_type.startsWith("image/") &&
        !existing.mime_type.startsWith("audio/") &&
        !existing.mime_type.startsWith("video/")
      ) {
        c.header("content-disposition", "attachment");
        c.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
      }
      return c.body(obj.body);
    },
  );

  app.post(
    "/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/review",
    reviewFlag,
    async (c) => {
      const actor = await w2RoomAccess(c, "room.message.send");
      if (actor instanceof Response) return actor;

      const body = await readJsonObj(c);
      if (!body) {
        return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
      }

      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (!REVIEW_ACTIONS.has(action)) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "action must be one of submit_review, request_changes, approve, publish.",
        );
      }

      let note: string | null = null;
      if (body.note !== undefined && body.note !== null) {
        if (typeof body.note !== "string") {
          return jsonErr(c, 400, "INVALID_INPUT", "note must be a string.");
        }
        note = redactSecrets(body.note.trim()).slice(0, 2000);
      }

      const rawExpectedVersion =
        body.expected_version !== undefined ? body.expected_version : body.version;
      let expectedVersion: number | null = null;
      if (rawExpectedVersion !== undefined && rawExpectedVersion !== null) {
        if (
          typeof rawExpectedVersion !== "number" ||
          !Number.isSafeInteger(rawExpectedVersion) ||
          rawExpectedVersion < 1
        ) {
          return jsonErr(c, 400, "INVALID_INPUT", "expected_version must be a positive integer.");
        }
        expectedVersion = rawExpectedVersion;
      }

      const reviewAction = action as ReviewAction;
      if (
        (reviewAction === "approve" || reviewAction === "publish") &&
        (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver"))
      ) {
        return jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Human owner or approver role is required to approve or publish artifacts.",
        );
      }

      const existing = await loadArtifact(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        c.req.param("artifactId"),
      );
      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
      }

      if (expectedVersion !== null && existing.current_version !== expectedVersion) {
        return jsonErr(
          c,
          409,
          "VERSION_CONFLICT",
          `Artifact version changed (current ${existing.current_version}, expected ${expectedVersion}).`,
        );
      }

      const nextStatus = resolveReviewTransition(existing.review_status, reviewAction);
      if (!nextStatus) {
        return jsonErr(
          c,
          409,
          "INVALID_REVIEW_TRANSITION",
          `Cannot apply '${reviewAction}' when review_status is '${existing.review_status}'.`,
        );
      }

      const targetVersion = expectedVersion ?? existing.current_version;
      const nowIso = new Date().toISOString();
      const reviewId = createId("rev");

      const batchResults = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE w3_rich_artifacts
           SET review_status = ?, updated_at = ?
           WHERE id = ? AND org_id = ? AND room_id = ? AND review_status = ? AND current_version = ?`,
        ).bind(
          nextStatus,
          nowIso,
          existing.id,
          actor.orgId,
          actor.roomId,
          existing.review_status,
          targetVersion,
        ),
        c.env.DB.prepare(
          `INSERT INTO w3_artifact_reviews (
             id, artifact_id, org_id, room_id, version, action, from_status, to_status,
             reviewer_type, reviewer_id, note, created_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM w3_rich_artifacts
             WHERE id = ? AND org_id = ? AND room_id = ?
               AND review_status = ? AND current_version = ? AND updated_at = ?
           )`,
        ).bind(
          reviewId,
          existing.id,
          actor.orgId,
          actor.roomId,
          targetVersion,
          reviewAction,
          existing.review_status,
          nextStatus,
          actor.actorType,
          actor.actorId,
          note,
          nowIso,
          existing.id,
          actor.orgId,
          actor.roomId,
          nextStatus,
          targetVersion,
          nowIso,
        ),
      ]);

      if ((batchResults[0]?.meta?.changes ?? 0) === 0) {
        const latest = await loadArtifact(c.env.DB, actor.orgId, actor.roomId, existing.id);
        if (latest && latest.current_version !== targetVersion) {
          return jsonErr(
            c,
            409,
            "VERSION_CONFLICT",
            "Artifact changed concurrently while under review.",
          );
        }
        return jsonErr(
          c,
          409,
          "INVALID_REVIEW_TRANSITION",
          "Artifact review_status changed concurrently.",
        );
      }

      await recordRoomActivity(c.env.DB, actor, `rich_artifact.${reviewAction}`, existing.id);
      if (reviewAction === "request_changes") {
        await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`)
          .recordMissionProgress({
            orgId: actor.orgId,
            roomId: actor.roomId,
            employeeId: actor.actorType === "employee" ? actor.actorId : null,
            taskId: existing.id,
            artifactHash: `v${targetVersion}`,
            kind: "review_rejected",
          })
          .catch(() => {});
      } else if (reviewAction === "approve" || reviewAction === "publish") {
        await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`)
          .recordMissionProgress({
            orgId: actor.orgId,
            roomId: actor.roomId,
            employeeId: actor.actorType === "employee" ? actor.actorId : null,
            taskId: existing.id,
            artifactHash: `v${targetVersion}`,
            kind: "review_approved",
          })
          .catch(() => {});
      }
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        category: "task.approval",
        action: `rich_artifact.${reviewAction}`,
        targetType: "w3_rich_artifact",
        targetId: existing.id,
        metadata: {
          room_id: actor.roomId,
          from_status: existing.review_status,
          to_status: nextStatus,
          version: targetVersion,
        },
      });

      const [updated, review] = await Promise.all([
        loadArtifact(c.env.DB, actor.orgId, actor.roomId, existing.id),
        c.env.DB.prepare(
          `SELECT * FROM w3_artifact_reviews WHERE id = ? AND org_id = ? AND room_id = ?`,
        )
          .bind(reviewId, actor.orgId, actor.roomId)
          .first<ArtifactReviewRow>(),
      ]);

      return c.json({
        artifact: updated ? serializeArtifact(updated) : serializeArtifact(existing),
        review,
      });
    },
  );

  app.post(
    "/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/comments",
    reviewFlag,
    async (c) => {
      const actor = await w2RoomAccess(c, "room.message.send");
      if (actor instanceof Response) return actor;

      const existing = await loadArtifact(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        c.req.param("artifactId"),
      );
      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
      }

      const body = await readJsonObj(c);
      if (!body) {
        return jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object.");
      }

      const anchorKind = typeof body.anchor_kind === "string" ? body.anchor_kind.trim() : "";
      const anchorRef = typeof body.anchor_ref === "string" ? body.anchor_ref.trim() : "";
      const commentBody = typeof body.body === "string" ? body.body.trim() : "";

      if (!ANCHOR_KINDS.has(anchorKind) || !anchorRef || anchorRef.length > 128) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "anchor_kind must be line|region|cell|pin and anchor_ref must be 1..128 chars.",
        );
      }
      if (!commentBody || commentBody.length > 4000) {
        return jsonErr(c, 400, "INVALID_INPUT", "body must be between 1 and 4000 characters.");
      }
      if (redactSecrets(commentBody) !== commentBody) {
        return jsonErr(
          c,
          400,
          "SECRET_DETECTED",
          "Comment body must not contain secret credentials.",
        );
      }

      const commentId = makeCommentId();
      const nowIso = new Date().toISOString();

      await c.env.DB.prepare(
        `INSERT INTO w3_artifact_comments (
           id, artifact_id, org_id, room_id, anchor_kind, anchor_ref, body,
           resolved, resolved_by, resolved_at, author_type, author_id,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?)`,
      )
        .bind(
          commentId,
          existing.id,
          actor.orgId,
          actor.roomId,
          anchorKind,
          anchorRef,
          commentBody,
          actor.actorType,
          actor.actorId,
          nowIso,
          nowIso,
        )
        .run();

      await recordRoomActivity(c.env.DB, actor, "rich_artifact.comment_created", existing.id);

      const comment = await c.env.DB.prepare(
        `SELECT * FROM w3_artifact_comments WHERE id = ? AND org_id = ? AND room_id = ?`,
      )
        .bind(commentId, actor.orgId, actor.roomId)
        .first<ArtifactCommentRow>();

      return c.json({ comment }, 201);
    },
  );

  app.post(
    "/orgs/:orgId/rooms/:roomId/collab/artifacts/:artifactId/comments/:commentId/resolve",
    reviewFlag,
    async (c) => {
      const actor = await w2RoomAccess(c, "room.message.send");
      if (actor instanceof Response) return actor;

      const existing = await loadArtifact(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        c.req.param("artifactId"),
      );
      if (!existing) {
        return jsonErr(c, 404, "NOT_FOUND", "Rich artifact was not found.");
      }

      const commentId = c.req.param("commentId");
      if (!COMMENT_ID_RE.test(commentId)) {
        return jsonErr(c, 404, "NOT_FOUND", "Comment was not found.");
      }

      const nowIso = new Date().toISOString();
      const updated = await c.env.DB.prepare(
        `UPDATE w3_artifact_comments
         SET resolved = 1,
             resolved_by = ?,
             resolved_at = ?,
             updated_at = ?
         WHERE id = ? AND artifact_id = ? AND org_id = ? AND room_id = ?
         RETURNING *`,
      )
        .bind(actor.actorId, nowIso, nowIso, commentId, existing.id, actor.orgId, actor.roomId)
        .first<ArtifactCommentRow>();

      if (!updated) {
        return jsonErr(c, 404, "NOT_FOUND", "Comment was not found.");
      }

      await recordRoomActivity(c.env.DB, actor, "rich_artifact.comment_resolved", commentId);
      return c.json({ comment: updated });
    },
  );
}
