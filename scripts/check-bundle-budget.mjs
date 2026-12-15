import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

const TARGETS = [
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

function extractInitialJsAssets(html) {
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

function measureTarget(target, forceBuild) {
  const indexHtmlPath = resolve(target.distDir, "index.html");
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
  const assetsDir = resolve(target.distDir, "assets");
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

  const chunks = [];
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  for (const ref of refs) {
    const relPath = ref.replace(/^\/+/, "");
    const absPath = resolve(target.distDir, relPath);
    if (!existsSync(absPath)) {
      throw new Error(`Referenced JS asset not found: ${absPath}`);
    }
    const buf = readFileSync(absPath);
    const rawBytes = buf.byteLength;
    const gzipBytes = gzipSync(buf).byteLength;
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    chunks.push({ asset: ref, rawBytes, gzipBytes });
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

main();
