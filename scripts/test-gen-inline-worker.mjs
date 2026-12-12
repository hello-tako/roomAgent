import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, unlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { generate } from "./gen-inline-worker.mjs";
import { origins } from "../packages/domain/src/brand.ts";

async function setup(t, opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kumiro-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dist = join(dir, "dist"),
    out = join(dir, "out.mjs");
  await mkdir(join(dist, "assets"), { recursive: true });
  await mkdir(join(dist, "nested"));
  await writeFile(join(dist, "index.html"), "<style>body{color:tan}</style><h1>Home</h1>");
  await writeFile(join(dist, "nested", "index.html"), "Nested");
  await writeFile(join(dist, "_headers"), "not a public file");
  await writeFile(join(dist, "assets", "logo.png"), Buffer.from([255, 0, 1, 222]));
  await writeFile(join(dist, "assets", "app.js"), "export const ok=true;");
  const args = { dist, out, env: "local", ...opts };
  const build = async () => {
    await generate(args);
    return (await import(pathToFileURL(out))).default;
  };
  return { args, dir, dist, out, build };
}
const get = (worker, path, opts = {}, origin = origins.local.SITE_URL) =>
  worker.fetch(new globalThis.Request(origin + path, opts));
test("deterministic Worker preserves binary and MIME, strict security and cache policies", async (t) => {
  const { build, args, out } = await setup(t);
  const worker = await build();
  const first = await readFile(out);
  await generate(args);
  assert.deepEqual(await readFile(out), first);
  const image = get(worker, "/assets/logo.png");
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), Uint8Array.of(255, 0, 1, 222));
  const head = get(worker, "/assets/app.js", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("content-length"), "21");
  assert.match(head.headers.get("content-type"), /^text\/javascript/);
  assert.equal(
    head.headers.get("strict-transport-security"),
    "max-age=63072000; includeSubDomains; preload",
  );
  assert.equal(head.headers.get("x-content-type-options"), "nosniff");
  assert.equal(head.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.ok(head.headers.get("permissions-policy").includes("camera=()"));
  const csp = head.headers.get("content-security-policy");
  assert.match(csp, /style-src 'self' 'sha256-/);
  assert.ok(csp.includes("https://challenges.cloudflare.com"));
  assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
  const other = await setup(t, { surface: "admin" });
  const admin = get(await other.build(), "/", {}, origins.local.ADMIN_URL);
  assert.equal(admin.headers.get("cache-control"), "private, no-store");
  assert.ok(!admin.headers.get("content-security-policy").includes("challenges.cloudflare.com"));
});
test("navigation fallback is not an asset, method, host, or hidden-path bypass", async (t) => {
  const worker = await (await setup(t, { fallback: "spa" })).build(),
    html = { headers: { accept: "text/html" } };
  assert.match(await get(worker, "/tasks/123", html).text(), /Home/);
  assert.equal(await get(worker, "/nested", html).text(), "Nested");
  for (const p of [
    "/missing.js",
    "/assets/lost",
    "/.env",
    "/_headers",
    "/%2ehidden",
    "/nosuch/icon.svg",
  ])
    assert.equal(get(worker, p, html).status, 404, p);
  assert.equal(get(worker, "/missing").status, 404);
  assert.equal(get(worker, "/%zz", html).status, 400);
  assert.equal(get(worker, "/nested%2findex.html", html).status, 400);
  assert.equal(get(worker, "/", { method: "POST" }).status, 405);
  assert.equal(get(worker, "/", {}, "http://stranger.localhost").status, 404);
  const www = get(worker, "/a?q=1", {}, "http://www.localhost:5174");
  assert.equal(www.status, 301);
  assert.equal(www.headers.get("location"), origins.local.SITE_URL + "/a?q=1");
  const strict = await (await setup(t, { fallback: "404" })).build();
  assert.equal(get(strict, "/unknown", html).status, 404);
});
test("reject private inputs, links, maps and output recursion; never overwrite on failure", async (t) => {
  const { dir, dist, args, out } = await setup(t);
  await writeFile(out, "last good build");
  for (const name of [".env", "source.map", "credentials.json"]) {
    await writeFile(join(dist, name), "not for public use");
    await assert.rejects(generate(args));
    await unlink(join(dist, name));
  }
  for (const data of [
    "//# sourceMappingURL=data:application/json;base64,synthetic",
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
  ]) {
    await writeFile(join(dist, "accidental.js"), data);
    await assert.rejects(generate(args));
    await unlink(join(dist, "accidental.js"));
  }
  await symlink(out, join(dist, "bundle.js"));
  await assert.rejects(generate(args));
  await unlink(join(dist, "bundle.js"));
  await link(out, join(dist, "bundle.js"));
  await assert.rejects(generate(args));
  await unlink(join(dist, "bundle.js"));
  await assert.rejects(generate({ ...args, out: join(dist, "out.js") }));
  await symlink(dist, join(dir, "alias"));
  await assert.rejects(generate({ ...args, out: join(dir, "alias", "out.js") }));
  await assert.rejects(generate({ ...args, dist: join(dir, "alias") }));
  assert.equal(await readFile(out, "utf8"), "last good build");
});

test("default landing serves flat locale paths, including localized 404 with a real not-found status", async (t) => {
  const { dist, build } = await setup(t);
  await mkdir(join(dist, "vi"));
  for (const [name, body] of [
    ["vi.html", "Vietnamese home"],
    ["vi/docs.html", "Vietnamese docs"],
    ["vi/404.html", "Missing VI"],
    ["404.html", "Missing EN"],
  ])
    await writeFile(join(dist, name), body);
  const worker = await build(),
    html = { headers: { accept: "text/html" } };
  for (const [path, code, body] of [
    ["/vi", 200, "Vietnamese home"],
    ["/vi/docs", 200, "Vietnamese docs"],
    ["/vi/docs/", 200, "Vietnamese docs"],
    ["/vi/no-such-route", 404, "Missing VI"],
    ["/404", 404, "Missing EN"],
    ["/vi/404.html", 404, "Missing VI"],
    ["/other", 404, "Missing EN"],
  ]) {
    const res = get(worker, path, html);
    assert.equal(res.status, code, path);
    assert.equal(await res.text(), body, path);
  }
  assert.equal(get(worker, "/missing.js", html).status, 404);
});
