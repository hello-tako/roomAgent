import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

export const TARGETS = [
  {
    name: "landing",
    filter: "@ai-company/landing",
    distDir: resolve(ROOT_DIR, "apps/landing/dist"),
    surfacePrefix: "LandingApp-",
    maxGzipBytes: 200 * 1024, // 204,800 B
  },
  {
    name: "web",
    filter: "@ai-company/web",
    distDir: resolve(ROOT_DIR, "apps/web/dist"),
    surfacePrefix: "ConsoleApp-",
    maxGzipBytes: 350 * 1024, // 358,400 B
  },
];

export function extractInitialJsAssets(html) {
  const seen = new Set();
  const assets = [];

  const scriptRe = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  const scriptAltRe = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*\btype=["']module["'][^>]*>/gi;
  const preloadRe = /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  const preloadAltRe =
    /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\brel=["']modulepreload["'][^>]*>/gi;

  for (const re of [scriptRe, scriptAltRe, preloadRe, preloadAltRe]) {
    let match;
    while ((match = re.exec(html)) !== null) {
      const ref = match[1];
      if (!ref || seen.has(ref)) continue;
      seen.add(ref);
      assets.push(ref);
    }
  }

  return assets;
}

/**
 * Extracts synchronous static ESM imports (`import ... from "./chunk.js"`,
 * `import "./chunk.js"`, and `export ... from "./chunk.js"`).
 * Dynamic `import("./lazy.js")` calls are intentionally NOT included.
 */
export function extractStaticEsmImports(sourceCode, filePath = "chunk.js") {
  const sf = ts.createSourceFile(
    filePath,
    sourceCode,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS,
  );
  const specifiers = [];
  for (const stmt of sf.statements) {
    if (
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      specifiers.push(stmt.moduleSpecifier.text);
    }
  }
  return specifiers;
}

export function collectInitialJsModuleGraph(distDir, seedRefs) {
  const rootDir = resolve(distDir);
  const visited = new Set();
  const queue = [];

  for (const ref of seedRefs) {
    const cleanRef = ref.split(/[?#]/)[0];
    if (!/\.(?:m?js)$/i.test(cleanRef)) continue;
    const absPath = resolve(rootDir, cleanRef.replace(/^\/+/, ""));
    queue.push(absPath);
  }

  const orderedPaths = [];
  while (queue.length > 0) {
    const currentPath = queue.shift();
    if (visited.has(currentPath)) continue;
    if (currentPath !== rootDir && !currentPath.startsWith(rootDir + sep)) {
      throw new Error(`JS import escapes distDir: ${currentPath}`);
    }
    if (!existsSync(currentPath)) {
      throw new Error(`Referenced JS asset not found: ${currentPath}`);
    }
    visited.add(currentPath);
    orderedPaths.push(currentPath);

    const code = readFileSync(currentPath, "utf8");
    const staticSpecs = extractStaticEsmImports(code, currentPath);
    for (const rawSpec of staticSpecs) {
      const spec = rawSpec.split(/[?#]/)[0];
      if (!/\.(?:m?js)$/i.test(spec)) continue;
      let nextPath = null;
      if (spec.startsWith(".")) {
        nextPath = resolve(dirname(currentPath), spec);
      } else if (spec.startsWith("/")) {
        nextPath = resolve(rootDir, spec.replace(/^\/+/, ""));
      }
      if (nextPath && !visited.has(nextPath)) {
        queue.push(nextPath);
      }
    }
  }

  return orderedPaths;
}

export function measureTarget(target, forceBuild = false) {
  const distDir = resolve(target.distDir);
  const indexHtmlPath = resolve(distDir, "index.html");
  if (forceBuild || !existsSync(indexHtmlPath)) {
    execFileSync("pnpm", ["--filter", target.filter, "build"], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
  }

  if (!existsSync(indexHtmlPath)) {
    throw new Error(`Missing build output: ${indexHtmlPath}`);
  }

  const html = readFileSync(indexHtmlPath, "utf8");
  const refs = extractInitialJsAssets(html);
  const assetsDir = resolve(distDir, "assets");
  if (existsSync(assetsDir) && target.surfacePrefix) {
    const surfaceEntry = readdirSync(assetsDir).find(
      (name) => name.startsWith(target.surfacePrefix) && name.endsWith(".js"),
    );
    if (!surfaceEntry) {
      throw new Error(
        `Missing initial dynamic surface chunk (${target.surfacePrefix}*.js) in ${assetsDir}`,
      );
    }
    const surfaceRef = `/assets/${surfaceEntry}`;
    if (!refs.includes(surfaceRef)) {
      refs.push(surfaceRef);
    }
  }
  if (refs.length === 0) {
    throw new Error(`No module scripts or modulepreloads found in ${indexHtmlPath}`);
  }

  const graphPaths = collectInitialJsModuleGraph(distDir, refs);
  const chunks = [];
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  for (const absPath of graphPaths) {
    const buf = readFileSync(absPath);
    const rawBytes = buf.byteLength;
    const gzipBytes = gzipSync(buf).byteLength;
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    const asset = "/" + relative(distDir, absPath).split(sep).join("/");
    chunks.push({ asset, rawBytes, gzipBytes });
  }

  const pass = totalGzipBytes <= target.maxGzipBytes;
  return {
    app: target.name,
    filter: target.filter,
    totalRawBytes,
    totalGzipBytes,
    maxGzipBytes: target.maxGzipBytes,
    headroomBytes: target.maxGzipBytes - totalGzipBytes,
    pass,
    chunks,
  };
}

function main() {
  const forceBuild = process.argv.includes("--build");
  const results = [];
  let failed = false;

  for (const target of TARGETS) {
    const report = measureTarget(target, forceBuild);
    results.push(report);
    if (!report.pass) failed = true;
  }

  console.log(JSON.stringify({ status: failed ? "FAIL" : "PASS", targets: results }, null, 2));
  if (failed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
