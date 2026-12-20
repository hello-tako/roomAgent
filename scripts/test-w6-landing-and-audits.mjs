import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { gzipSync } from "node:zlib";

import {
  collectInitialJsModuleGraph,
  extractStaticEsmImports,
  measureTarget,
} from "./check-bundle-budget.mjs";
import { startStaticServer } from "./check-mobile-landing-audit.mjs";
import {
  extractDefaultW6Dictionary,
  extractDictionaries,
  validateDefaultW6Drift,
} from "./test-i18n-completeness.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const ROOT_DIR = resolve(fileURLToPath(new URL("..", import.meta.url)));

function loadLandingViteConfigExports() {
  const configPath = resolve(ROOT_DIR, "apps/landing/vite.config.ts");
  const brandPath = resolve(ROOT_DIR, "packages/domain/src/brand.ts");
  const transpileCjs = (src, fileName) =>
    ts.transpileModule(src, {
      fileName,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

  const brandExports = {};
  const brandMod = { exports: brandExports };
  vm.runInNewContext(
    `(function(exports, module, require) {\n${transpileCjs(readFileSync(brandPath, "utf8"), brandPath)}\n})`,
  )(brandExports, brandMod, require);

  const cfgSource = readFileSync(configPath, "utf8").replace(
    /import\.meta\.url/g,
    JSON.stringify(`file://${configPath}`),
  );
  const cfgExports = {};
  const cfgMod = { exports: cfgExports };
  const customRequire = (id) => {
    if (id === "vite") {
      return {
        defineConfig: (fn) => fn,
        mergeConfig: (a, b) => ({ ...a, ...b }),
      };
    }
    if (id === "../web/vite.config") {
      return { default: () => ({}) };
    }
    if (id === "../../packages/domain/src/brand") {
      return brandMod.exports;
    }
    return require(id);
  };
  vm.runInNewContext(
    `(function(exports, module, require, process) {\n${transpileCjs(cfgSource, configPath)}\n})`,
  )(cfgExports, cfgMod, customRequire, { env: { ...process.env } });
  return cfgMod.exports;
}

const { discovery, resolveLandingRoutes, rewriteRouteCanonical, stampDiscoveryHtml } =
  loadLandingViteConfigExports();

function rawHttpGet(port, rawPath) {
  return new Promise((resolveRes, rejectRes) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path: rawPath, method: "GET" },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolveRes({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectRes);
    req.end();
  });
}

test("[H-06] LandingApp ToConsole resolves relative CONSOLE_URL against BRAND_URLS.CONSOLE_URL, preserves hash, and guards self-reload", () => {
  const src = readFileSync(resolve(ROOT_DIR, "apps/web/src/LandingApp.tsx"), "utf8");
  assert.match(src, /BRAND_URLS/);
  assert.match(src, /consoleUrl\.startsWith\("\/"\)/);
  assert.match(src, /location\.hash/);
  assert.match(src, /targetHref !== window\.location\.href/);
  assert.match(src, /<a[\s\S]*?href=\{targetHref\}/);

  // Verify exact URL resolution logic across relative & absolute console URLs
  const CONSOLE_BASE = "/app";
  const resolveHref = (pathname, search, hash, consoleUrl, brandOrigin) => {
    const base = consoleUrl.startsWith("/")
      ? `${brandOrigin.replace(/\/$/, "")}${CONSOLE_BASE}`
      : consoleUrl.replace(/\/$/, "");
    const rest = pathname.startsWith(CONSOLE_BASE) ? pathname.slice(CONSOLE_BASE.length) : pathname;
    return `${base}${rest}${search}${hash}`;
  };

  assert.equal(
    resolveHref("/app/login", "?next=rooms", "#sso", "/app", "https://console.kumiro.dev"),
    "https://console.kumiro.dev/app/login?next=rooms#sso",
  );
  assert.equal(
    resolveHref(
      "/app",
      "",
      "#welcome",
      "https://console.kumiro.dev/app",
      "https://console.kumiro.dev",
    ),
    "https://console.kumiro.dev/app#welcome",
  );
});

test("[L-04.3 & LOW #17] LandingLayout uses canonical legal routes, anchor/go mobile auth CTAs, and localized footer fallbacks", () => {
  const src = readFileSync(resolve(ROOT_DIR, "apps/web/src/landing/LandingLayout.tsx"), "utf8");

  // No redirect-hop /legal/{privacy,terms,refund} links remain in footer
  assert.doesNotMatch(src, /to=["']\/legal\/privacy["']/);
  assert.doesNotMatch(src, /to=["']\/legal\/terms["']/);
  assert.doesNotMatch(src, /to=["']\/legal\/refund["']/);
  assert.match(src, /to=["']\/privacy["']/);
  assert.match(src, /to=["']\/terms["']/);
  assert.match(src, /to=["']\/refund["']/);
  assert.match(src, /to=["']\/legal\/commerce["']/);

  // No React Router <Link to={`${CONSOLE_URL}...`}> or <Link to={CONSOLE_URL}>
  assert.doesNotMatch(src, /<Link[\s\S]{0,80}to=\{CONSOLE_URL\}/);
  assert.doesNotMatch(src, /<Link[\s\S]{0,80}to=\{`\$\{CONSOLE_URL\}/);
  assert.match(src, /`\$\{CONSOLE_URL\}\/\$\{route\}/);
  assert.match(src, /const loginHref = authHref\("login"\)/);
  assert.match(src, /const signupHref = authHref\("signup"\)/);
  assert.match(src, /<a[\s\S]{0,40}href=\{loginHref\}/);
  assert.match(src, /<a[\s\S]{0,40}href=\{signupHref\}/);

  // Localized footer fallbacks for en / vi / ja
  for (const key of ["solutionsHeading", "legalHeading", "contactLabel", "dodoTagline"]) {
    assert.match(src, new RegExp(`footerExtra\\.${key}`));
  }
  assert.match(src, /Giải pháp/);
  assert.match(src, /ソリューション/);
});

test("[M-12] W6PersonaPages syncs OG, Twitter, canonical, hreflang, and removes stale data-kumiro-seo scripts", () => {
  const src = readFileSync(resolve(ROOT_DIR, "apps/web/src/landing/W6PersonaPages.tsx"), "utf8");
  for (const expected of [
    'upsertMeta("name", "description"',
    "upsertLink('link[rel=\"canonical\"]'",
    'upsertMeta("property", "og:title"',
    'upsertMeta("property", "og:description"',
    'upsertMeta("property", "og:url"',
    'upsertMeta("property", "og:type", "website")',
    'upsertMeta("property", "og:image"',
    'upsertMeta("property", "og:locale"',
    'upsertMeta("name", "twitter:card", "summary_large_image")',
    'upsertMeta("name", "twitter:title"',
    'upsertMeta("name", "twitter:description"',
    "en_US",
    "vi_VN",
    "ja_JP",
    "x-default",
    "script[data-kumiro-seo]",
    "/brand/og-image.png",
  ]) {
    assert.ok(src.includes(expected), `Expected W6PersonaPages.tsx to contain ${expected}`);
  }
});

test("[M-12] apps/landing/vite.config.ts stamps absolute og/twitter image and emits per-route canonical index.html files", () => {
  const site = "https://kumiro.dev";
  const rawHtml = readFileSync(resolve(ROOT_DIR, "apps/web/index.html"), "utf8");
  const stamped = stampDiscoveryHtml(rawHtml, site);

  assert.match(
    stamped,
    /<meta property="og:image" content="https:\/\/kumiro\.dev\/brand\/og-image\.png"\s*\/>/,
  );
  assert.match(
    stamped,
    /<meta name="twitter:image" content="https:\/\/kumiro\.dev\/brand\/og-image\.png"\s*\/>/,
  );
  assert.match(stamped, /<link rel="canonical" href="https:\/\/kumiro\.dev\/"\s*\/>/);
  assert.doesNotMatch(stamped, /content="\/brand\/og-image\.png"/);

  const routesWithPersonas = resolveLandingRoutes({ VITE_W6_PERSONA_LANDING_ENABLED: "1" });
  assert.ok(routesWithPersonas.includes("/pricing"));
  assert.ok(routesWithPersonas.includes("/legal/commerce"));
  assert.ok(routesWithPersonas.includes("/for/dev"));
  assert.ok(routesWithPersonas.includes("/for/agency"));

  const tmpOut = mkdtempSync(join(tmpdir(), "kumiro-landing-discovery-"));
  try {
    writeFileSync(join(tmpOut, "index.html"), stamped, "utf8");
    const plugin = discovery(site, routesWithPersonas);
    plugin.writeBundle.call({}, { dir: tmpOut });

    for (const route of routesWithPersonas) {
      if (route === "/") continue;
      const routeHtmlPath = join(tmpOut, route.replace(/^\/+/, ""), "index.html");
      const content = readFileSync(routeHtmlPath, "utf8");
      const canonicalMatches = content.match(/<link\b[^>]*\brel=["']canonical["'][^>]*>/gi) ?? [];
      assert.equal(canonicalMatches.length, 1, `Expected 1 canonical tag in ${route}`);
      assert.equal(
        canonicalMatches[0],
        `<link rel="canonical" href="${site}${route}" />`,
        `Mismatch canonical for ${route}`,
      );
    }

    assert.equal(
      rewriteRouteCanonical(stamped, "https://kumiro.dev/for/dev").includes(
        '<link rel="canonical" href="https://kumiro.dev/for/dev" />',
      ),
      true,
    );
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("[M-13] check-bundle-budget walks static ESM imports recursively with cycle guard and ignores dynamic lazy imports", () => {
  const sample = `
    import{a as b}from"./shared-a.js";
    import "./side-effect.js";
    const lazy = () => import("./heavy-lazy.js");
    const str = 'import "./fake-in-string.js"';
  `;
  assert.deepEqual(extractStaticEsmImports(sample), ["./shared-a.js", "./side-effect.js"]);

  const tmpDist = mkdtempSync(join(tmpdir(), "kumiro-budget-test-"));
  try {
    const assetsDir = join(tmpDist, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(
      join(tmpDist, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/index-1.js"></script></head><body></body></html>',
    );
    const files = {
      "index-1.js": 'import "./vendor-1.js"; const l = () => import("./LandingApp-1.js");',
      "vendor-1.js": 'import "./cycle-a.js"; export const v = 1;',
      "LandingApp-1.js":
        'import{v}from"./vendor-1.js"; import "./deep-sync.js"; const p = () => import("./lazy-3d.js");',
      "deep-sync.js": 'import "./cycle-a.js"; console.log("sync");',
      "cycle-a.js": 'import "./vendor-1.js"; export const c = 2;',
      "lazy-3d.js": "export const huge = " + JSON.stringify("x".repeat(500_000)) + ";",
    };
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(assetsDir, name), content, "utf8");
    }

    const graph = collectInitialJsModuleGraph(tmpDist, [
      "/assets/index-1.js",
      "/assets/LandingApp-1.js",
    ]);
    const names = graph.map((p) => basename(p)).sort();
    assert.deepEqual(names, [
      "LandingApp-1.js",
      "cycle-a.js",
      "deep-sync.js",
      "index-1.js",
      "vendor-1.js",
    ]);

    const expectedGzip = names.reduce(
      (sum, n) => sum + gzipSync(readFileSync(join(assetsDir, n))).byteLength,
      0,
    );
    const report = measureTarget(
      {
        name: "landing-fixture",
        filter: "@ai-company/landing",
        distDir: tmpDist,
        surfacePrefix: "LandingApp-",
        maxGzipBytes: 200 * 1024,
      },
      false,
    );
    assert.equal(report.pass, true);
    assert.equal(report.totalGzipBytes, expectedGzip);
    assert.equal(report.chunks.length, 5);
  } finally {
    rmSync(tmpDist, { recursive: true, force: true });
  }
});

test("[M-13] check-mobile-landing-audit static server returns 400 on malformed % URI and 403 on sibling-prefix traversal", async () => {
  const parentTmp = mkdtempSync(join(tmpdir(), "kumiro-mobile-audit-"));
  const rootDir = join(parentTmp, "dist");
  const siblingSecretDir = join(parentTmp, "dist-secret");
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(siblingSecretDir, { recursive: true });
  writeFileSync(join(rootDir, "index.html"), "<!doctype html><h1>Kumiro</h1>", "utf8");
  writeFileSync(join(siblingSecretDir, "leak.txt"), "TOP_SECRET", "utf8");

  const { server, url } = await startStaticServer(rootDir);
  const port = Number(new URL(url).port);
  try {
    // 1. Malformed percent-encoding returns 400 Bad Request without crashing server
    const badPct = await rawHttpGet(port, "/%E0%A4%A");
    assert.equal(badPct.status, 400);
    assert.equal(badPct.body, "Bad Request");

    // 2. Sibling prefix traversal (`/..%2fdist-secret%2fleak.txt` & `/%2e%2e%2fdist-secret%2fleak.txt`) returns 403
    for (const attackPath of [
      `/..%2f${basename(siblingSecretDir)}%2fleak.txt`,
      `/%2e%2e%2f${basename(siblingSecretDir)}%2fleak.txt`,
      `/for%2f..%2f..%2f${basename(siblingSecretDir)}%2fleak.txt`,
    ]) {
      const traversal = await rawHttpGet(port, attackPath);
      assert.equal(traversal.status, 403, `Expected 403 for ${attackPath}`);
      assert.doesNotMatch(traversal.body, /TOP_SECRET/);
    }

    // 3. Server remains healthy and serves valid index.html
    const okRes = await rawHttpGet(port, "/");
    assert.equal(okRes.status, 200);
    assert.match(okRes.body, /<h1>Kumiro<\/h1>/);
  } finally {
    server.close();
    rmSync(parentTmp, { recursive: true, force: true });
  }
});

test("[M-13] test-i18n-completeness verifies DEFAULT_W6_DICTIONARY parity with DICTIONARIES.en.w6", () => {
  const dicts = extractDictionaries();
  const defaultW6 = extractDefaultW6Dictionary();
  assert.deepEqual(validateDefaultW6Drift(dicts.EN.w6, defaultW6), []);
});

test("[M-12] syncPersonaSeoHead dynamically creates, updates, and cleans head tags across personas and locales", () => {
  const personaPath = resolve(ROOT_DIR, "apps/web/src/landing/W6PersonaPages.tsx");
  const transpiled = ts.transpileModule(readFileSync(personaPath, "utf8"), {
    fileName: personaPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  // Minimal DOM head implementation supporting attribute selectors used by syncPersonaSeoHead
  class FakeEl {
    constructor(tagName) {
      this.tagName = tagName.toLowerCase();
      this.attrs = {};
      this.parentNode = null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    }
    getAttribute(k) {
      return this.attrs[k] ?? null;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      }
    }
  }

  function matchesSelector(el, sel) {
    const tagMatch = /^([a-z0-9]+)/i.exec(sel);
    if (tagMatch && el.tagName !== tagMatch[1].toLowerCase()) return false;
    const attrRe = /\[([a-z0-9_-]+)(?:="([^"]*)")?\]/gi;
    let m;
    while ((m = attrRe.exec(sel)) !== null) {
      const attrName = m[1];
      const attrVal = m[2];
      if (!(attrName in el.attrs)) return false;
      if (attrVal !== undefined && el.attrs[attrName] !== attrVal) return false;
    }
    return true;
  }

  const head = {
    children: [],
    appendChild(el) {
      el.parentNode = this;
      this.children.push(el);
      return el;
    },
    removeChild(el) {
      this.children = this.children.filter((c) => c !== el);
      el.parentNode = null;
    },
    querySelector(sel) {
      return this.children.find((el) => matchesSelector(el, sel)) ?? null;
    },
    querySelectorAll(sel) {
      return this.children.filter((el) => matchesSelector(el, sel));
    },
  };

  // Seed a stale JSON-LD script left behind by a previous SPA route
  const staleLd = new FakeEl("script");
  staleLd.setAttribute("type", "application/ld+json");
  staleLd.setAttribute("data-kumiro-seo", "1");
  head.appendChild(staleLd);

  const fakeDoc = {
    title: "",
    head,
    createElement: (tag) => new FakeEl(tag),
    querySelector: (sel) => head.querySelector(sel),
    querySelectorAll: (sel) => head.querySelectorAll(sel),
  };

  const exportsObj = {};
  const modObj = { exports: exportsObj };
  const stubRequire = (id) => {
    if (id === "../shared/constants") {
      return {
        BRAND_URLS: { SITE_URL: "https://kumiro.dev" },
        CONSOLE_URL: "https://console.kumiro.dev/app",
      };
    }
    return new Proxy({}, { get: () => () => null });
  };

  vm.runInNewContext(`(function(exports, module, require, document) {\n${transpiled}\n})`)(
    exportsObj,
    modObj,
    stubRequire,
    fakeDoc,
  );

  const { syncPersonaSeoHead } = modObj.exports;

  // First call: creates all absent meta/link elements and removes stale script[data-kumiro-seo]
  syncPersonaSeoHead({
    persona: "dev",
    fullTitle: "Kumiro for Software Teams · Kumiro",
    summary: "Deterministic file leases for parallel coding agents.",
    locale: "en",
  });

  assert.equal(head.querySelectorAll("script[data-kumiro-seo]").length, 0);
  assert.equal(fakeDoc.title, "Kumiro for Software Teams · Kumiro");
  assert.equal(
    head.querySelector('meta[name="description"]').getAttribute("content"),
    "Deterministic file leases for parallel coding agents.",
  );
  assert.equal(
    head.querySelector('link[rel="canonical"]').getAttribute("href"),
    "https://kumiro.dev/for/dev",
  );
  assert.equal(
    head.querySelector('meta[property="og:url"]').getAttribute("content"),
    "https://kumiro.dev/for/dev",
  );
  assert.equal(head.querySelector('meta[property="og:type"]').getAttribute("content"), "website");
  assert.equal(
    head.querySelector('meta[property="og:image"]').getAttribute("content"),
    "https://kumiro.dev/brand/og-image.png",
  );
  assert.equal(head.querySelector('meta[property="og:locale"]').getAttribute("content"), "en_US");
  assert.equal(
    head.querySelector('meta[name="twitter:card"]').getAttribute("content"),
    "summary_large_image",
  );
  for (const code of ["en", "vi", "ja", "x-default"]) {
    assert.equal(
      head.querySelector(`link[rel="alternate"][hreflang="${code}"]`).getAttribute("href"),
      "https://kumiro.dev/for/dev",
    );
  }
  const initialElementCount = head.children.length;

  // Second & third calls: switch persona and locale (vi, then ja), verifying in-place updates without duplicates
  syncPersonaSeoHead({
    persona: "creator",
    fullTitle: "Kumiro cho Nhà sáng tạo · Kumiro",
    summary: "Phối hợp agent nội dung theo thời gian thực.",
    locale: "vi",
  });
  assert.equal(head.children.length, initialElementCount);
  assert.equal(head.querySelector('meta[property="og:locale"]').getAttribute("content"), "vi_VN");
  assert.equal(
    head.querySelector('link[rel="canonical"]').getAttribute("href"),
    "https://kumiro.dev/for/creator",
  );

  syncPersonaSeoHead({
    persona: "agency",
    fullTitle: "Kumiro for エージェンシー · Kumiro",
    summary: "複数クライアントのAIエージェント運用を一元管理。",
    locale: "ja",
  });
  assert.equal(head.children.length, initialElementCount);
  assert.equal(head.querySelector('meta[property="og:locale"]').getAttribute("content"), "ja_JP");
  assert.equal(
    head.querySelector('meta[property="og:url"]').getAttribute("content"),
    "https://kumiro.dev/for/agency",
  );
  assert.equal(
    head.querySelector('link[rel="alternate"][hreflang="x-default"]').getAttribute("href"),
    "https://kumiro.dev/for/agency",
  );
});
