#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));
const I18N_DIR = resolve(ROOT_DIR, "apps/web/src/shared/i18n");
const I18N_FILE = resolve(ROOT_DIR, "apps/web/src/shared/i18n.tsx");
const SCAN_ROOTS = [resolve(ROOT_DIR, "apps/web/src"), resolve(ROOT_DIR, "apps/admin/src")];
const DIST_ROOTS = [resolve(ROOT_DIR, "apps/web/dist"), resolve(ROOT_DIR, "apps/landing/dist")];

const USER_FACING_JSX_ATTRS = new Set([
  "title",
  "label",
  "placeholder",
  "aria-label",
  "aria-description",
  "alt",
  "description",
  "subtitle",
  "helperText",
  "eyebrow",
  "heading",
  "message",
  "emptyTitle",
  "emptyDescription",
  "confirmLabel",
  "cancelLabel",
  "tooltip",
]);

const TOAST_CALLEE_NAMES = new Set(["toast", "pushToast", "setNotice", "setError"]);
const TOAST_OBJECT_KEYS = new Set(["title", "description", "message"]);

/** Universal brand, protocol, and short UI tokens that legitimately remain identical across EN/VI/JA. */
const UNTRANSLATED_ALLOWLIST = new Set([
  "Kumiro",
  "Free",
  "Pro",
  "Team",
  "Enterprise",
  "API",
  "MCP",
  "CLI",
  "SDK",
  "PAT",
  "BYOK",
  "OAuth",
  "OAuth 2.1",
  "GitHub",
  "Google",
  "2FA",
  "TOTP",
  "SSO",
  "PDF",
  "CSV",
  "JSON",
  "TOML",
  "YAML",
  "URL",
  "HTTP",
  "HTTPS",
  "SSE",
  "SLA",
  "PR",
  "PRs",
  "ID",
  "USD",
  "A2A",
  "ACP",
  "Email",
  "Webhook",
  "Webhooks",
  "Agents",
  "Markdown",
  "Cursor",
  "Codex",
  "Codex CLI",
  "Claude",
  "Claude Code",
  "Claude.ai",
  "ChatGPT",
  "Gemini",
  "Gemini CLI",
  "VS Code",
  "Windsurf",
  "Cline",
  "Telegram",
  "Slack",
  "Discord",
  "LINE",
  "Zalo",
  "Zalo OA",
  "Microsoft Teams",
  "OpenClaw",
  "Hermes",
  "Hermes Agent",
  "Meta Muse",
  "Muse",
  "Manus Cue",
  "Cue",
  "Hark",
  "Grok",
  "Grok Bot",
  "OpenAI Dots",
  "Claude Duet",
  "Poke",
  "Perplexity Computer",
  "FPT AI / Neo",
  "n8n",
  "Make",
  "Zapier",
  "DeepSeek",
  "OpenRouter",
  "Groq",
  "OpenAI",
  "Anthropic",
  "xAI",
  "xAI Grok",
  "Dodo Payments",
  "Cloudflare",
  "EN",
  "VI",
  "JA",
  "English",
  "Tiếng Việt",
  "日本語",
  "GitHub Copilot",
  "Zoom",
  "Demo",
  "FAQ",
  "Status",
  "Changelog",
]);

const JARGON_RULES = [
  { name: "internal-wave-or-version", regex: /\b(W[1-8]|V[7-9]|V10|V11)\b/g },
  { name: "hyperion", regex: /\bHyperion\b/g },
  { name: "tarjan-scc", regex: /\bTarjan SCC\b/g },
  { name: "disabled-off", regex: /\bdisabled_off\b/g },
  { name: "feature-disabled", regex: /\bFEATURE_DISABLED\b/g },
  { name: "enable-flag", regex: /\bENABLE_[A-Z0-9_]+\b/g },
  { name: "vite-flag", regex: /\bVITE_[A-Z0-9_]+\b/g },
  { name: "fts5", regex: /\bFTS5\b/g },
  { name: "kg-v2", regex: /\bKG v2\b/g },
  { name: "room-join", regex: /\broom_join\b/g },
  { name: "room-heartbeat", regex: /\broom_heartbeat\b/g },
  { name: "placeholder-prefix", regex: /\bplaceholder-[a-z0-9_-]*/g },
  { name: "join-94", regex: /\bJOIN-94\b/g },
  { name: "v9-preview", regex: /\bV9_PREVIEW_[A-Z0-9_]*/g },
  { name: "v10-preview", regex: /\bV10_PREVIEW_[A-Z0-9_]*/g },
  { name: "coming-soon", regex: /\b(?:coming soon|sắp ra mắt)\b/gi },
];

const PREVIEW_ID_RULES = [
  { name: "v9-preview-id", regex: /\bV9_PREVIEW_[A-Z0-9_]*/g },
  { name: "v10-preview-id", regex: /\bV10_PREVIEW_[A-Z0-9_]*/g },
];

const DIST_RULES = [
  { name: "v9-preview-dist", regex: /V9_PREVIEW_[A-Z0-9_]*/g },
  { name: "v10-preview-dist", regex: /V10_PREVIEW_[A-Z0-9_]*/g },
  { name: "join-94-dist", regex: /\bJOIN-94\b/g },
];

const URL_RE = /^(?:https?|wss?|mailto):\/\/\S+$|^mailto:\S+$/i;
const PATH_RE = /^(?:\/|~\/|\.\/|\.\.\/)[^\s]*$/;
const PLACEHOLDER_RE = /^(?:\{\{[^{}]+\}\}|\{[^{}]+\}|@[A-Za-z0-9_.-]+|#[A-Za-z0-9_.-]+|<[^<>]+>)$/;
const NUMBER_CURRENCY_RE =
  /^[+\-$€£¥₫]?\s*\d[\d.,\s:/–—-]*\s*(?:%|ms|s|m|h|d|px|KB|MB|GB|TB|USD|JPY|VND|mo|yr)?$/i;
const DOMAIN_OR_EMAIL_RE = /^(?:[A-Za-z0-9._%+-]+@)?(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,15}(?::\d+)?$/;

function relPath(absPath) {
  return relative(ROOT_DIR, absPath).split(sep).join("/");
}

function isPlainObject(val) {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function evalAstNode(node, sourceFile, pathLabel) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (ts.isNumericLiteral(node)) {
    return Number(node.text);
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (
    ts.isPrefixUnaryExpression(node) &&
    node.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(node.operand)
  ) {
    return -Number(node.operand.text);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = evalAstNode(node.left, sourceFile, `${pathLabel}(lhs)`);
    const right = evalAstNode(node.right, sourceFile, `${pathLabel}(rhs)`);
    if (typeof left === "string" && typeof right === "string") {
      return left + right;
    }
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return evalAstNode(node.expression, sourceFile, pathLabel);
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map((el, idx) => evalAstNode(el, sourceFile, `${pathLabel}[${idx}]`));
  }
  if (ts.isObjectLiteralExpression(node)) {
    const out = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        throw new Error(`Unsupported property kind at ${pathLabel}: ${prop.getText(sourceFile)}`);
      }
      const key =
        ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
          ? prop.name.text
          : prop.name.getText(sourceFile);
      out[key] = evalAstNode(prop.initializer, sourceFile, `${pathLabel}.${key}`);
    }
    return out;
  }
  throw new Error(`Unsupported AST node at ${pathLabel}: ${ts.SyntaxKind[node.kind]}`);
}

function parseSourceFile(filePath, sourceText) {
  const ext = extname(filePath).toLowerCase();
  const kind = ext === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, kind);
}

function extractSingleLocaleFromFile(filePath, expectedName) {
  const sourceText = readFileSync(filePath, "utf8");
  const sourceFile = parseSourceFile(filePath, sourceText);
  const lower = expectedName.toLowerCase();
  let matched = null;
  let defaultExport = null;

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const name = node.name.text;
      if (name === expectedName || name === lower || name === "DICTIONARY") {
        matched = evalAstNode(node.initializer, sourceFile, `${expectedName}`);
      }
    } else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      if (ts.isIdentifier(node.expression)) {
        return;
      }
      defaultExport = evalAstNode(node.expression, sourceFile, `${expectedName}(default)`);
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return matched ?? defaultExport;
}

export function extractDictionaries() {
  if (existsSync(I18N_DIR) && statSync(I18N_DIR).isDirectory()) {
    const found = {};
    const sources = [];
    for (const [code, base] of [
      ["EN", "en"],
      ["VI", "vi"],
      ["JA", "ja"],
    ]) {
      const tsPath = resolve(I18N_DIR, `${base}.ts`);
      const tsxPath = resolve(I18N_DIR, `${base}.tsx`);
      const chosen = existsSync(tsPath) ? tsPath : existsSync(tsxPath) ? tsxPath : null;
      if (chosen) {
        found[code] = extractSingleLocaleFromFile(chosen, code);
        sources.push(relPath(chosen));
      }
    }
    return { dicts: found, sourceLabel: sources.join(", ") || relPath(I18N_DIR) };
  }

  const sourceText = readFileSync(I18N_FILE, "utf8");
  const sourceFile = parseSourceFile(I18N_FILE, sourceText);
  const found = {};

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      if ((name === "EN" || name === "VI" || name === "JA") && node.initializer) {
        found[name] = evalAstNode(node.initializer, sourceFile, name);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { dicts: found, sourceLabel: relPath(I18N_FILE) };
}

function isAllowlistedUntranslated(raw) {
  const trimmed = raw.trim();
  if (trimmed.length < 4 || !/[A-Za-z]/.test(trimmed)) return true;
  if (UNTRANSLATED_ALLOWLIST.has(trimmed)) return true;
  if (URL_RE.test(trimmed) || PATH_RE.test(trimmed)) return true;
  if (PLACEHOLDER_RE.test(trimmed) || NUMBER_CURRENCY_RE.test(trimmed)) return true;
  if (DOMAIN_OR_EMAIL_RE.test(trimmed)) return true;

  // Allow pure placeholder/whitespace combinations like "{count} · {label}".
  const withoutPlaceholders = trimmed
    .replace(/\{\{[^{}]+\}\}/g, "")
    .replace(/\{[^{}]+\}/g, "")
    .replace(/[·•|/,:;()[\]\-–—_+\s\d]/g, "");
  if (withoutPlaceholders.length === 0) return true;

  return false;
}

function makeExcerpt(text, matchIndex = 0, maxLen = 96) {
  const before = text.slice(0, matchIndex).replace(/\s+/g, " ");
  const full = text.replace(/\s+/g, " ").trim();
  if (full.length <= maxLen) return full;
  const approxIdx = Math.max(0, before.trimStart().length - 1);
  const start = Math.max(0, Math.min(full.length - maxLen, approxIdx - Math.floor(maxLen / 3)));
  const slice = full.slice(start, start + maxLen);
  return `${start > 0 ? "…" : ""}${slice}${start + maxLen < full.length ? "…" : ""}`;
}

function checkI18n() {
  const parity = [];
  const untranslated = [];
  let leafCount = 0;
  let sourceLabel = relPath(I18N_FILE);

  let dicts;
  try {
    const extracted = extractDictionaries();
    dicts = extracted.dicts;
    sourceLabel = extracted.sourceLabel;
  } catch (err) {
    parity.push(
      `Failed to parse i18n dictionaries (${sourceLabel}): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { parity, untranslated, leafCount, sourceLabel };
  }

  for (const code of ["EN", "VI", "JA"]) {
    if (!isPlainObject(dicts[code])) {
      parity.push(`Missing or non-object dictionary: ${code}`);
    }
  }
  if (parity.length > 0) {
    return { parity, untranslated, leafCount, sourceLabel };
  }

  function compare(enVal, viVal, jaVal, keyPath) {
    if (Array.isArray(enVal)) {
      if (!Array.isArray(viVal)) {
        parity.push(`${keyPath}: VI is not an array`);
        return;
      }
      if (!Array.isArray(jaVal)) {
        parity.push(`${keyPath}: JA is not an array`);
        return;
      }
      if (viVal.length !== enVal.length) {
        parity.push(`${keyPath}: array length mismatch (EN=${enVal.length}, VI=${viVal.length})`);
      }
      if (jaVal.length !== enVal.length) {
        parity.push(`${keyPath}: array length mismatch (EN=${enVal.length}, JA=${jaVal.length})`);
      }
      const len = Math.min(enVal.length, viVal.length, jaVal.length);
      for (let i = 0; i < len; i += 1) {
        compare(enVal[i], viVal[i], jaVal[i], `${keyPath}[${i}]`);
      }
      return;
    }

    if (isPlainObject(enVal)) {
      if (!isPlainObject(viVal)) {
        parity.push(`${keyPath}: VI is not an object`);
        return;
      }
      if (!isPlainObject(jaVal)) {
        parity.push(`${keyPath}: JA is not an object`);
        return;
      }
      for (const k of Object.keys(enVal)) {
        const next = keyPath ? `${keyPath}.${k}` : k;
        if (!(k in viVal)) parity.push(`Missing VI key: ${next}`);
        if (!(k in jaVal)) parity.push(`Missing JA key: ${next}`);
        if (k in viVal && k in jaVal) {
          compare(enVal[k], viVal[k], jaVal[k], next);
        }
      }
      for (const k of Object.keys(viVal)) {
        if (!(k in enVal))
          parity.push(`Extra VI key not in EN: ${keyPath ? `${keyPath}.${k}` : k}`);
      }
      for (const k of Object.keys(jaVal)) {
        if (!(k in enVal))
          parity.push(`Extra JA key not in EN: ${keyPath ? `${keyPath}.${k}` : k}`);
      }
      return;
    }

    leafCount += 1;
    if (typeof enVal === "string") {
      if (typeof viVal !== "string") parity.push(`${keyPath}: VI is not a string`);
      if (typeof jaVal !== "string") parity.push(`${keyPath}: JA is not a string`);
      if (enVal.trim().length > 0) {
        if (typeof viVal === "string" && viVal.trim().length === 0) {
          parity.push(`Empty VI string: ${keyPath}`);
        }
        if (typeof jaVal === "string" && jaVal.trim().length === 0) {
          parity.push(`Empty JA string: ${keyPath}`);
        }
      }
      if (!isAllowlistedUntranslated(enVal)) {
        if (typeof viVal === "string" && viVal === enVal) {
          untranslated.push(`[VI=EN] ${keyPath}: "${makeExcerpt(enVal)}"`);
        }
        if (typeof jaVal === "string" && jaVal === enVal) {
          untranslated.push(`[JA=EN] ${keyPath}: "${makeExcerpt(enVal)}"`);
        }
      }
      return;
    }

    if (typeof viVal !== typeof enVal || typeof jaVal !== typeof enVal) {
      parity.push(`${keyPath}: primitive type mismatch`);
    }
  }

  compare(dicts.EN, dicts.VI, dicts.JA, "");
  return { parity, untranslated, leafCount, sourceLabel };
}

function collectSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test" || entry.name === "e2e" || entry.name === "node_modules") {
        continue;
      }
      collectSourceFiles(abs, out);
      continue;
    }
    if (!/\.(?:ts|tsx)$/.test(entry.name)) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name)) continue;
    out.push(abs);
  }
  return out;
}

function isCopyModule(rel) {
  return (
    rel === "apps/web/src/shared/i18n.tsx" ||
    rel.startsWith("apps/web/src/shared/i18n/") ||
    rel.startsWith("apps/web/src/landing/docs/agents/") ||
    rel === "apps/web/src/landing/w8/w8-copy.ts"
  );
}

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

function collectStringExpressions(node, sink) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    sink(node, node.text);
    return;
  }
  if (ts.isTemplateExpression(node)) {
    sink(node.head, node.head.text);
    for (const span of node.templateSpans) {
      collectStringExpressions(span.expression, sink);
      sink(span.literal, span.literal.text);
    }
    return;
  }
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    collectStringExpressions(node.expression, sink);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectStringExpressions(node.whenTrue, sink);
    collectStringExpressions(node.whenFalse, sink);
    return;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    collectStringExpressions(node.left, sink);
    collectStringExpressions(node.right, sink);
  }
}

function getPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text;
  return null;
}

function lineNumberOf(sourceFile, node, offsetInNode = 0) {
  const pos = Math.min(sourceFile.getEnd(), node.getStart(sourceFile) + offsetInNode);
  return sourceFile.getLineAndCharacterOfPosition(pos).line + 1;
}

function isInsideTypeOrImport(node) {
  let cur = node.parent;
  while (cur) {
    if (
      ts.isImportDeclaration(cur) ||
      ts.isExportDeclaration(cur) ||
      ts.isInterfaceDeclaration(cur) ||
      ts.isTypeAliasDeclaration(cur) ||
      ts.isTypeNode(cur)
    ) {
      return true;
    }
    if (ts.isPropertyAssignment(cur) && cur.name === node) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function checkSources() {
  const jargon = [];
  const previewIds = [];
  const seenJargon = new Set();

  const files = SCAN_ROOTS.flatMap((root) => collectSourceFiles(root)).sort();

  for (const absPath of files) {
    const rel = relPath(absPath);
    const sourceText = readFileSync(absPath, "utf8");
    const sourceFile = parseSourceFile(absPath, sourceText);
    const copyFile = isCopyModule(rel);

    const recordText = (node, text) => {
      if (!text || !text.trim()) return;
      const quoteOffset =
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
          ? 1
          : 0;
      for (const rule of JARGON_RULES) {
        rule.regex.lastIndex = 0;
        let match;
        while ((match = rule.regex.exec(text)) !== null) {
          const line = lineNumberOf(
            sourceFile,
            node,
            quoteOffset + Math.min(match.index, text.length),
          );
          const excerpt = makeExcerpt(text, match.index);
          const dedupeKey = `${rel}:${line}:${rule.name}`;
          if (seenJargon.has(dedupeKey)) continue;
          seenJargon.add(dedupeKey);
          jargon.push(`${rel}:${line} [${rule.name}] "${excerpt}"`);
        }
      }
    };

    function visit(node) {
      if (ts.isJsxText(node)) {
        const trimmed = node.getText(sourceFile).trim();
        if (trimmed) recordText(node, trimmed);
      } else if (ts.isJsxAttribute(node)) {
        const attrName = node.name.getText(sourceFile);
        if (USER_FACING_JSX_ATTRS.has(attrName) && node.initializer) {
          if (ts.isStringLiteral(node.initializer)) {
            recordText(node.initializer, node.initializer.text);
          } else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
            collectStringExpressions(node.initializer.expression, recordText);
          }
        }
      } else if (ts.isCallExpression(node)) {
        const callee = getCalleeName(node.expression);
        if (callee && TOAST_CALLEE_NAMES.has(callee) && node.arguments.length > 0) {
          const firstArg = node.arguments[0];
          if (ts.isObjectLiteralExpression(firstArg)) {
            for (const prop of firstArg.properties) {
              if (!ts.isPropertyAssignment(prop)) continue;
              const key = getPropertyKeyName(prop.name);
              if (key && TOAST_OBJECT_KEYS.has(key)) {
                collectStringExpressions(prop.initializer, recordText);
              }
            }
          } else {
            collectStringExpressions(firstArg, recordText);
          }
        }
      }

      if (copyFile) {
        if (
          (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
          !isInsideTypeOrImport(node)
        ) {
          recordText(node, node.text);
        } else if (ts.isTemplateExpression(node) && !isInsideTypeOrImport(node)) {
          recordText(node.head, node.head.text);
          for (const span of node.templateSpans) {
            recordText(span.literal, span.literal.text);
          }
        }
      }

      ts.forEachChild(node, visit);
    }

    visit(sourceFile);

    // Raw identifier scan for V9_PREVIEW_ / V10_PREVIEW_ across non-test source files.
    const lines = sourceText.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i];
      for (const rule of PREVIEW_ID_RULES) {
        rule.regex.lastIndex = 0;
        let match;
        while ((match = rule.regex.exec(lineText)) !== null) {
          previewIds.push(`${rel}:${i + 1} [${rule.name}] "${match[0]}"`);
        }
      }
    }
  }

  return { jargon, previewIds, scannedFiles: files.length };
}

function checkDistBundles() {
  const findings = [];
  const checkedDirs = [];
  let scannedBundles = 0;

  for (const distRoot of DIST_ROOTS) {
    const assetsDir = resolve(distRoot, "assets");
    if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) continue;
    checkedDirs.push(relPath(assetsDir));
    const entries = readdirSync(assetsDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
      scannedBundles += 1;
      const abs = join(assetsDir, entry.name);
      const rel = relPath(abs);
      const content = readFileSync(abs, "utf8");
      for (const rule of DIST_RULES) {
        rule.regex.lastIndex = 0;
        const hits = new Set();
        let match;
        let count = 0;
        while ((match = rule.regex.exec(content)) !== null) {
          count += 1;
          hits.add(match[0]);
        }
        if (count > 0) {
          const sample = [...hits].slice(0, 5).join(", ");
          findings.push(`${rel} [${rule.name}] ${count} match(es): "${sample}"`);
        }
      }
    }
  }

  return { findings, checkedDirs, scannedBundles };
}

function printSection(title, items) {
  console.log(`\n=== ${title} (${items.length}) ===`);
  if (items.length === 0) {
    console.log("  (none)");
    return;
  }
  for (const item of items) {
    console.log(`  ${item}`);
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const reportMode = args.has("--report");
  const explicitCheckDist = args.has("--check-dist");

  const i18n = checkI18n();
  const sources = checkSources();
  const shouldCheckDist =
    explicitCheckDist || DIST_ROOTS.some((d) => existsSync(resolve(d, "assets")));
  const dist = shouldCheckDist
    ? checkDistBundles()
    : { findings: [], checkedDirs: [], scannedBundles: 0 };

  if (reportMode || i18n.parity.length > 0) printSection("i18n parity", i18n.parity);
  if (reportMode || i18n.untranslated.length > 0) {
    printSection("i18n untranslated (identical to EN)", i18n.untranslated);
  }
  if (reportMode || sources.jargon.length > 0) {
    printSection("User-facing jargon / mock blacklist", sources.jargon);
  }
  if (reportMode || sources.previewIds.length > 0) {
    printSection("Raw preview identifiers (V9_PREVIEW_ / V10_PREVIEW_)", sources.previewIds);
  }
  if (reportMode || dist.findings.length > 0) {
    const label =
      dist.checkedDirs.length > 0
        ? `Dist bundle scan (${dist.scannedBundles} files in ${dist.checkedDirs.join(", ")})`
        : "Dist bundle scan (no dist/assets directory found)";
    printSection(label, dist.findings);
  }

  const total =
    i18n.parity.length +
    i18n.untranslated.length +
    sources.jargon.length +
    sources.previewIds.length +
    dist.findings.length;

  const summary = {
    mode: reportMode ? "report" : "strict",
    i18nSource: i18n.sourceLabel,
    i18nLeaves: i18n.leafCount,
    scannedSourceFiles: sources.scannedFiles,
    distChecked: dist.checkedDirs,
    scannedDistBundles: dist.scannedBundles,
    counts: {
      i18nParity: i18n.parity.length,
      i18nUntranslated: i18n.untranslated.length,
      jargonBlacklist: sources.jargon.length,
      previewIdentifiers: sources.previewIds.length,
      distBundle: dist.findings.length,
      total,
    },
  };

  console.log("\n=== Summary ===");
  console.log(JSON.stringify(summary, null, 2));

  if (!reportMode && total > 0) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main();
}
