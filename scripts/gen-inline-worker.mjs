#!/usr/bin/env node
// Alternative to Workers Static Assets, for reviewed, PUBLIC build output only.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { origins } from "../packages/domain/src/brand.ts";

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};
const surfaces = { landing: "SITE_URL", console: "CONSOLE_URL", admin: "ADMIN_URL" };
const limit = 6 * 1024 * 1024; // pre-base64, conservatively below paid Worker upload limit; dry-run checks actual gzip size
const sha = (s) => "'sha256-" + createHash("sha256").update(s).digest("base64") + "'";

function serve(request, files, opts) {
  const u = new URL(request.url);
  const reply = (status, body, extra = {}) =>
    new globalThis.Response(request.method === "HEAD" ? null : body, {
      status,
      headers: { ...opts.headers, ...extra },
    });
  if (u.origin !== opts.site && u.origin === opts.www && opts.surface === "landing")
    return reply(301, null, { location: opts.site + u.pathname + u.search });
  if (u.origin !== opts.origin) return reply(404, "Not found");
  if (!["HEAD", "GET"].includes(request.method))
    return reply(405, "Method not allowed", { allow: "GET, HEAD" });
  let key;
  try {
    if (/%(?:2f|5c)/i.test(u.pathname)) return reply(400, "Invalid path");
    key = decodeURIComponent(u.pathname);
  } catch {
    return reply(400, "Invalid path");
  }
  if (
    [...key].some((c) => c === "\\" || c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) ||
    key.split("/").some((s) => s.startsWith(".") || s.startsWith("_"))
  )
    return reply(404, "Not found");
  const lookup = (k) => (Object.hasOwn(files, k) ? files[k] : undefined);
  const dir = key.endsWith("/") ? key : key + "/";
  // Cloudflare Assets drop-trailing-slash mode serves flat prerendered pages at clean URLs.
  const page = key.replace(/\/+$/, "");
  const pageFallback =
    !page.split("/").pop()?.includes(".") && !/^\/(?:assets|brand|fonts)\//.test(key);
  let file =
    lookup(key) ??
    (pageFallback ? lookup(page + ".html") : undefined) ??
    lookup(dir + "index.html");
  let status =
    opts.surface === "landing" && /^\/(?:vi\/|ja\/)?404(?:\.html)?$/.test(page) ? 404 : 200;
  if (
    !file &&
    opts.fallback === "spa" &&
    !key.split("/").some((s) => s.includes(".")) &&
    !/^\/(?:assets|brand|fonts)\//.test(key) &&
    (request.mode === "navigate" || /\btext\/html\b/i.test(request.headers.get("accept") || ""))
  )
    file = lookup("/index.html");
  if (!file && opts.surface === "landing" && pageFallback) {
    const language = /^\/(vi|ja)(?:\/|$)/.exec(key)?.[1];
    file = (language && lookup("/" + language + "/404.html")) || lookup("/404.html");
    status = 404;
  }
  if (!file) return reply(404, "Not found");
  const [type, data, size] = file;
  return reply(
    status,
    request.method === "HEAD"
      ? null
      : Uint8Array.from(globalThis.atob(data), (c) => c.charCodeAt(0)),
    { "content-type": type, "content-length": String(size) },
  );
}

export async function generate({
  dist,
  out,
  surface = "landing",
  fallback = surface === "landing" ? "404" : "spa",
  env = "prod-kumiro",
}) {
  if (
    !dist ||
    !out ||
    !Object.hasOwn(surfaces, surface) ||
    !Object.hasOwn(origins, env) ||
    !["spa", "404"].includes(fallback)
  )
    throw Error(
      "Expected --dist DIR --out FILE [--surface landing|console|admin] [--fallback spa|404] [--env local|staging|prod-kumiro]",
    );
  const root = await realpath(dist);
  if ((await lstat(dist)).isSymbolicLink() || !(await lstat(root)).isDirectory())
    throw Error("Expected real dist directory");
  const output = resolve(await realpath(dirname(resolve(out))), basename(out));
  const rel = relative(root, output);
  if (!(rel === ".." || rel.startsWith(".." + sep)) || !/\.(?:m?js)$/.test(output))
    throw Error("Output must be a JS file outside dist");
  const existing = await lstat(output).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (existing && !existing.isFile()) throw Error("Refusing non-file output");
  const files = Object.create(null);
  let bytes = 0,
    count = 0;
  const styles = new Set(),
    scripts = new Set();
  async function visit(dir, prefix) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name),
        key = prefix + "/" + name,
        st = await lstat(path);
      if (st.isSymbolicLink()) throw Error("Symlinks are not public build assets");
      // Wrangler metadata must never be served as an asset. This Worker supplies its own policy.
      if (prefix === "" && ["_headers", "_redirects", "_routes.json"].includes(name) && st.isFile())
        continue;
      if (
        !/^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(name) ||
        /(?:^|[.-])(?:secret|private|credentials?|env)(?:[.-]|$)/i.test(name)
      )
        throw Error("Unexpected private or unsupported entry in dist");
      if (st.isDirectory()) {
        await visit(path, key);
        continue;
      }
      const type = types[extname(name).toLowerCase()];
      if (!type || !st.isFile() || st.nlink !== 1 || ++count > 4096 || (bytes += st.size) > limit)
        throw Error("Unsupported asset type, link or bundle size");
      const buf = await readFile(path);
      if (type.startsWith("text/") || /(?:json|xml)/.test(type)) {
        const body = buf.toString("utf8");
        if (
          /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----|\b(?:gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})|(?:\/\/[#@]|\/\*[#@])\s*sourceMappingURL=/i.test(
            body,
          )
        )
          throw Error("Possible private credential or embedded source map in build output");
      }
      if (type.startsWith("text/html")) {
        const html = buf.toString("utf8").replace(/\r\n?/g, "\n");
        for (const m of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi))
          styles.add(sha(m[1]));
        for (const m of html.matchAll(
          /<script\s+type=["']application\/ld\+json["']\s*>([\s\S]*?)<\/script\s*>/gi,
        ))
          scripts.add(sha(m[1]));
      }
      files[key] = [type, buf.toString("base64"), buf.length];
    }
  }
  await visit(root, "");
  if (!files["/index.html"]) throw Error("dist/index.html required");
  const urls = origins[env];
  const site = new URL(urls.SITE_URL),
    origin = urls[surfaces[surface]],
    api = urls.API_URL;
  const www = new URL(site);
  www.hostname = env === "local" ? "www.localhost" : "www." + site.hostname;
  const challenge = surface === "landing" ? " https://challenges.cloudflare.com" : "";
  const headers = {
    "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    "x-frame-options": "DENY",
    "cache-control": surface === "landing" ? "no-cache" : "private, no-store",
    "content-security-policy": [
      "default-src 'self'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      ["script-src 'self'" + challenge, ...scripts].join(" "),
      ["style-src 'self'", ...styles].join(" "),
      ...(surface === "landing" ? [] : ["style-src-attr 'unsafe-inline'"]),
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self' " +
        api +
        (surface === "console" ? " " + api.replace(/^http/, "ws") : "") +
        challenge,
      "frame-src " + (challenge.trim() || "'none'"),
      "form-action 'self'" + (surface === "landing" ? " " + api : ""),
    ].join("; "),
  };
  const opts = { headers, surface, fallback, origin, site: site.origin, www: www.origin };
  const source =
    "/* Generated by gen-inline-worker.mjs; no external asset requests. */\nconst files = " +
    JSON.stringify(files) +
    ";\nconst options = " +
    JSON.stringify(opts) +
    ";\nconst serve = " +
    serve.toString() +
    ";\nexport default {fetch(request) {return serve(request,files,options)}};\n";
  const tmp = output + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, source, { flag: "wx" });
    await rename(tmp, output);
  } finally {
    await unlink(tmp).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  }
  return { count, bytes };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(
        ["dist", "out", "surface", "fallback", "env"].map((k) => [k, { type: "string" }]),
      ),
    });
    const { count, bytes } = await generate(values);
    console.log(`Generated inline Worker: ${count} files, ${bytes} asset bytes.`);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
