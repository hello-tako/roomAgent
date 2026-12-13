import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { authConfig, authFixtureChecks, publicChecks, offlineTransport } from "./smoke-kumiro.mjs";
const urls = {
  SITE_URL: "https://site.localhost",
  CONSOLE_URL: "https://console.localhost",
  ADMIN_URL: "https://admin.localhost",
  API_URL: "https://api.localhost",
};
const team = "https://access.localhost",
  R = globalThis.Response;
const example = () => ({
  CF_ACCESS_CLIENT_ID: "fixture-id",
  CF_ACCESS_CLIENT_SECRET: randomBytes(16).toString("hex"),
  JOIN_CODE: randomBytes(32).toString("hex"),
  KUMIRO_SMOKE_PR_URL: "https://github.com/fixture-only/example/pull/1",
  KUMIRO_SMOKE_ROOM_ID: "room_" + randomBytes(16).toString("hex"),
  KUMIRO_SMOKE_CHANGED_PATH: "smoke/kumiro/test.txt",
});
test("CLI ignores credentials and arbitrary URL overrides in default offline mode", () => {
  const path = fileURLToPath(new URL("./smoke-kumiro.mjs", import.meta.url));
  for (const flags of [[], ["--offline"]]) {
    const output = execFileSync(process.execPath, [path, ...flags], {
      env: { MCP_URL: "https://not-a-target.invalid", ...example() },
      encoding: "utf8",
    });
    assert.match(output, /OFFLINE fixture \(no network\): 7\/7/);
    assert.match(output, /Authenticated MCP: not run/);
  }
});
test("public checks reject wrong canonical, broken SPA subroute, weak HSTS, wrong redirect, Access lookalike, broken console, unhealthy backend, open MCP", async () => {
  assert.equal((await publicChecks(urls, team, offlineTransport)).length, 7);
  for (const [target, fn] of [
    [
      urls.SITE_URL + "/",
      () =>
        new R('<link rel="canonical" href="https://other.localhost/">', {
          headers: {
            "content-type": "text/html",
            "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
          },
        }),
    ],
    [
      urls.SITE_URL + "/pricing",
      () => new R("Not found", { status: 404, headers: { "content-type": "text/html" } }),
    ],
    [
      urls.SITE_URL + "/",
      () =>
        new R('<link rel="canonical" href="' + urls.SITE_URL + '/">', {
          headers: { "content-type": "text/html", "strict-transport-security": "max-age=63072000" },
        }),
    ],
    [
      "https://www.site.localhost/robots.txt?smoke=1",
      () => new R(null, { status: 302, headers: { location: urls.SITE_URL + "/" } }),
    ],
    [
      urls.ADMIN_URL + "/",
      () =>
        new R(null, {
          status: 302,
          headers: {
            location: "https://access.localhost.fake.localhost/cdn-cgi/access/login/admin",
          },
        }),
    ],
    [
      urls.ADMIN_URL + "/",
      () => new R(null, { status: 302, headers: { location: team + "/unrelated" } }),
    ],
    [
      urls.CONSOLE_URL + "/",
      () => new R(null, { status: 500, headers: { "content-type": "text/html" } }),
    ],
    [urls.API_URL + "/healthz", () => R.json({ ok: false })],
    [urls.API_URL + "/mcp", () => R.json({ ok: true })],
  ])
    await assert.rejects(
      publicChecks(urls, team, (u, opts) => (target === u ? fn() : offlineTransport(u, opts))),
      /FAIL/,
    );
  await assert.rejects(
    publicChecks(urls, team, offlineTransport, { consoleRequiresAccess: true }),
    /FAIL CONSOLE_URL/,
  );
});
test("reject missing credentials and wildcard/path/PR outside designated fixture", () => {
  for (const [key, value] of [
    ["CF_ACCESS_CLIENT_ID", ""],
    ["JOIN_CODE", "x"],
    ["KUMIRO_SMOKE_PR_URL", "https://other.invalid/pull/1"],
    ["KUMIRO_SMOKE_CHANGED_PATH", "smoke/kumiro/../secrets"],
    ["KUMIRO_SMOKE_CHANGED_PATH", "smoke/kumiro/*"],
    ["KUMIRO_SMOKE_ROOM_ID", ""],
  ])
    assert.throws(() => authConfig({ ...example(), [key]: value }));
});
function authTransport(env, override) {
  const seen = [],
    bearer = randomBytes(32).toString("hex");
  const get = async (u, opts) => {
    assert.equal(u, urls.API_URL + "/mcp");
    assert.equal(opts.redirect, "manual");
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.headers["CF-Access-Client-Secret"], env.CF_ACCESS_CLIENT_SECRET);
    const { method, id, params } = JSON.parse(opts.body),
      packet = (result) => R.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize")
      return packet({ capabilities: { tools: {} }, protocolVersion: "2025-11-25" });
    if (method === "notifications/initialized") return new R(null, { status: 202 });
    const name = params.name,
      args = params.arguments;
    seen.push(name);
    if (name !== "room_join") assert.equal(opts.headers.authorization, "Bearer " + bearer);
    if (name === override)
      return new R(null, {
        status: 302,
        headers: { location: "https://untrusted.localhost/login" },
      });
    let result;
    switch (name) {
      case "room_join":
        assert.equal(args.join_code, env.JOIN_CODE);
        result = { employee_id: "emp_fixture", bearer, room_ids: [env.KUMIRO_SMOKE_ROOM_ID] };
        break;
      case "room_say":
        assert.equal(args.room_id, env.KUMIRO_SMOKE_ROOM_ID);
        assert.ok(!args.text.includes("@"));
        result = { seq: 42 };
        break;
      case "room_wait":
        assert.equal(args.since_seq, 41);
        result = { events: [{ seq: 42 }] };
        break;
      case "task_create":
        result = { task_id: "task_fixture" };
        break;
      case "task_claim":
        result = { state: "QUEUED" };
        break;
      case "task_update":
        result = {
          state: { deliver: "DELIVERED", ack: "ACKNOWLEDGED", start: "WORKING" }[args.transition],
        };
        break;
      case "lease_acquire":
        assert.deepEqual(args.paths, [env.KUMIRO_SMOKE_CHANGED_PATH]);
        result = { lease_id: "lease_fixture" };
        break;
      case "artifact_submit":
        assert.equal(args.pr_url, env.KUMIRO_SMOKE_PR_URL);
        result = { artifact_id: "art_fixture" };
        break;
      default:
        throw Error("Unexpected");
    }
    return packet({ structuredContent: result });
  };
  return { get, seen };
}
test("offline-only authenticated fixture exercises six operations including lease/approved PR, never merge", async () => {
  const env = example(),
    { get, seen } = authTransport(env);
  assert.equal((await authFixtureChecks(authConfig(env), get)).length, 6);
  assert.equal(seen.at(-1), "artifact_submit");
  assert.ok(!seen.some((s) => s.includes("merge")));
});
test("authenticated flow cannot follow redirects, expose credentials, or continue after failure", async () => {
  const env = example(),
    { get, seen } = authTransport(env, "room_say");
  await assert.rejects(
    authFixtureChecks(authConfig(env), get),
    (e) =>
      e.message.includes("room_say") &&
      !e.message.includes(env.CF_ACCESS_CLIENT_SECRET) &&
      !e.message.includes(env.JOIN_CODE),
  );
  assert.deepEqual(seen, ["room_join", "room_say"]);
});
