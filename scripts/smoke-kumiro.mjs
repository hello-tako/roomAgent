#!/usr/bin/env node
// Offline by default. No DNS, sockets or process credentials in fixture mode.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { origins } from "../packages/domain/src/brand.ts";

const deny = (condition, label) => {
  if (!condition) throw Error(label);
};
const prod = origins["prod-kumiro"];
const fixture = {
  SITE_URL: "https://site.localhost",
  CONSOLE_URL: "https://console.localhost",
  ADMIN_URL: "https://admin.localhost",
  API_URL: "https://api.localhost",
};
const fixtureTeam = "https://access.localhost";
export function offlineTransport(url, { method, redirect, headers }) {
  const u = new URL(url),
    h = new globalThis.Headers(headers);
  deny(
    u.hostname.endsWith(".localhost") &&
      redirect === "manual" &&
      ![...h.keys()].some((k) => /authorization|secret|client-id/i.test(k)),
    "offline scope",
  );
  const json = (v) => globalThis.Response.json(v);
  if (u.origin === fixture.SITE_URL && u.pathname === "/")
    return new globalThis.Response('<link rel="canonical" href="' + fixture.SITE_URL + '/">', {
      headers: {
        "content-type": "text/html",
        "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
      },
    });
  if (u.hostname === "www.site.localhost")
    return new globalThis.Response(null, {
      status: 301,
      headers: { location: fixture.SITE_URL + u.pathname + u.search },
    });
  if (u.origin === fixture.SITE_URL && u.pathname === "/pricing")
    return new globalThis.Response("<!doctype html><html><body>Pricing</body></html>", {
      headers: {
        "content-type": "text/html",
        "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
      },
    });
  if (u.origin === fixture.CONSOLE_URL && u.pathname === "/")
    return new globalThis.Response("<!doctype html><html><body>Console</body></html>", {
      headers: { "content-type": "text/html" },
    });
  if (u.origin === fixture.ADMIN_URL)
    return new globalThis.Response(null, {
      status: 302,
      headers: { location: fixtureTeam + "/cdn-cgi/access/login/" + u.hostname },
    });
  if (u.origin === fixture.API_URL && u.pathname === "/healthz") return json({ status: "ok" });
  if (u.origin === fixture.API_URL && u.pathname === "/mcp" && method === "POST")
    return new globalThis.Response(null, { status: 403 });
  throw Error("unknown offline route");
}

const wwwOrigin = (site) => "https://www." + new URL(site).hostname;
const requestOpts = (method = "GET", extra = {}) => ({
  method,
  ...extra,
  redirect: "manual",
  credentials: "omit",
  referrerPolicy: "no-referrer",
  signal: AbortSignal.timeout(12000),
});
function canonical(html, target) {
  const tags =
    html
      .replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
      .match(/<link\b[^>]*>/gi) || [];
  const records = tags
    .map((tag) =>
      Object.fromEntries(
        [
          ...tag.matchAll(/\s([a-zA-Z][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>\x60=]+))/g),
        ].map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4]]),
      ),
    )
    .filter((a) => (a.rel || "").toLowerCase().split(/\s+/).includes("canonical"));
  return records.length === 1 && records[0].href === target;
}
function redir(response, origin) {
  try {
    const u = new URL(response.headers.get("location"));
    return (
      u.origin === origin &&
      !u.username &&
      !u.password &&
      /^\/cdn-cgi\/access\/login(?:\/|$)/.test(u.pathname)
    );
  } catch {
    return false;
  }
}
export async function publicChecks(urls, accessTeam, get, options = {}) {
  const consoleRequiresAccess = options.consoleRequiresAccess === true;
  const report = [];
  const check = async (name, fn) => {
    try {
      deny(await fn(), name);
    } catch {
      throw Error("FAIL " + name);
    }
    report.push(name);
  };
  await check("apex HTML, canonical and two-year HSTS", async () => {
    const r = await get(urls.SITE_URL + "/", requestOpts());
    const h = (r.headers.get("strict-transport-security") || "")
      .toLowerCase()
      .split(";")
      .map((s) => s.trim());
    return (
      r.status === 200 &&
      /^text\/html\b/i.test(r.headers.get("content-type") || "") &&
      ["max-age=63072000", "includesubdomains", "preload"].every((s) => h.includes(s)) &&
      canonical(await r.text(), urls.SITE_URL + "/")
    );
  });
  await check("landing SPA subroute /pricing returns HTML", async () => {
    const r = await get(urls.SITE_URL + "/pricing", requestOpts());
    return r.status === 200 && /^text\/html\b/i.test(r.headers.get("content-type") || "");
  });
  await check("www permanent redirect preserves path and query", async () => {
    const suffix = "/robots.txt?smoke=1",
      r = await get(wwwOrigin(urls.SITE_URL) + suffix, requestOpts());
    return r.status === 301 && r.headers.get("location") === urls.SITE_URL + suffix;
  });
  await check(
    consoleRequiresAccess
      ? "CONSOLE_URL requires team Access login"
      : "CONSOLE_URL serves public OAuth console HTML",
    async () => {
      const r = await get(urls.CONSOLE_URL + "/", requestOpts());
      if (consoleRequiresAccess) return r.status === 302 && redir(r, accessTeam);
      return r.status === 200 && /^text\/html\b/i.test(r.headers.get("content-type") || "");
    },
  );
  await check("ADMIN_URL requires team Access login", async () => {
    const r = await get(urls.ADMIN_URL + "/", requestOpts());
    return r.status === 302 && redir(r, accessTeam);
  });
  await check("public API health", async () => {
    const r = await get(urls.API_URL + "/healthz", requestOpts());
    const b = await r.json();
    return r.status === 200 && (b.status === "ok" || b.ok === true);
  });
  await check("anonymous MCP is denied", async () => {
    const r = await get(
      urls.API_URL + "/mcp",
      requestOpts("POST", {
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    return r.status === 401 || r.status === 403;
  });
  return report;
}

export function authConfig(env) {
  const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/[1-9]\d*$/.exec(
    env.KUMIRO_SMOKE_PR_URL || "",
  );
  const file = env.KUMIRO_SMOKE_CHANGED_PATH || "";
  deny(
    pr &&
      pr[1].split("/").every((v) => v !== "." && v !== "..") &&
      /^smoke\/kumiro\/[\w-]+(?:\.[\w-]+)*$/.test(file) &&
      file.length <= 180,
    "Need an approved PR changing only one smoke/kumiro/<file>",
  );
  deny(
    /^room_[0-9a-f]{32}$/.test(env.KUMIRO_SMOKE_ROOM_ID || "") &&
      /^[a-f\d]{64}$/i.test(env.JOIN_CODE || ""),
    "Need approved smoke room and one-use join code",
  );
  deny(
    [env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET].every(
      (s) => typeof s === "string" && /^[!-~]+$/.test(s),
    ),
    "Need scoped Access service token",
  );
  return {
    pr: pr[0],
    repo: pr[1],
    file,
    room: env.KUMIRO_SMOKE_ROOM_ID,
    join: env.JOIN_CODE,
    access: {
      "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET,
    },
  };
}

// Repository MCP endpoint is stateless and responds with JSON. No discovery,
// redirects, cookie jar or caller-supplied URL can move credentials off-origin.
export const authFixtureChecks = (cfg, testTransport) =>
  mcpChecks(cfg, testTransport, fixture.API_URL + "/mcp");
const authChecks = (cfg) => mcpChecks(cfg, fetch, prod.API_URL + "/mcp");
async function mcpChecks(cfg, get, url) {
  const headers = {
    ...cfg.access,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  let id = 0,
    stage = "initialize";
  try {
    async function rpc(method, params) {
      const reqId = ++id;
      const r = await get(
        url,
        requestOpts("POST", {
          headers: { ...headers },
          body: JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }),
        }),
      );
      deny(
        r.status === 200 && /^application\/json\b/i.test(r.headers.get("content-type") || ""),
        stage,
      );
      const packet = await r.json();
      deny(
        packet.jsonrpc === "2.0" &&
          packet.id === reqId &&
          packet.result &&
          !packet.error &&
          !packet.result.isError,
        stage,
      );
      return packet.result;
    }
    const info = await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "kumiro-approval-smoke", version: "1" },
    });
    deny(info.capabilities?.tools && typeof info.protocolVersion === "string", stage);
    headers["MCP-Protocol-Version"] = info.protocolVersion;
    const notification = await get(
      url,
      requestOpts("POST", {
        headers: { ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    deny(notification.status === 202, stage);
    const tool = async (name, args, idem = false) => {
      stage = name;
      const r = await rpc("tools/call", {
        name,
        arguments: {
          ...args,
          ...(idem ? { idempotency_key: "smoke_" + randomUUID().replaceAll("-", "") } : {}),
        },
      });
      return r.structuredContent ?? JSON.parse(r.content[0].text);
    };
    const joined = await tool("room_join", {
      join_code: cfg.join,
      display_name: "KumiroSmoke",
      skills: ["mcp"],
      client: { name: "kumiro-approval-smoke", version: "1" },
    });
    deny(
      joined.room_ids?.includes(cfg.room) &&
        /^[a-f\d]{64}$/i.test(joined.bearer || "") &&
        typeof joined.employee_id === "string" &&
        joined.employee_id,
      stage,
    );
    headers.authorization = "Bearer " + joined.bearer;
    headers["x-employee-id"] = joined.employee_id;
    const said = await tool(
      "room_say",
      { room_id: cfg.room, text: "Approved Kumiro fixture check." },
      true,
    );
    deny(Number.isInteger(said.seq) && said.seq > 0, stage);
    const waited = await tool("room_wait", {
      room_id: cfg.room,
      since_seq: said.seq - 1,
      timeout_ms: 2000,
      only_relevant: false,
    });
    deny(
      waited.events?.some((e) => e.seq === said.seq),
      stage,
    );
    const task = await tool(
      "task_create",
      {
        room_id: cfg.room,
        title: "Kumiro fixture smoke",
        objective: "Verify the approved disposable fixture PR only.",
      },
      true,
    );
    deny(typeof task.task_id === "string" && task.task_id, stage);
    let t = await tool("task_claim", { task_id: task.task_id }, true);
    for (const [state, transition] of [
      ["QUEUED", "deliver"],
      ["DELIVERED", "ack"],
      ["ACKNOWLEDGED", "start"],
    ]) {
      if (t.state === state)
        t = await tool("task_update", { task_id: task.task_id, transition }, true);
    }
    deny(t.state === "WORKING", stage);
    const lease = await tool(
      "lease_acquire",
      { task_id: task.task_id, repo: cfg.repo, paths: [cfg.file], ttl_s: 300 },
      true,
    );
    deny(lease.lease_id, stage);
    const a = await tool(
      "artifact_submit",
      {
        task_id: task.task_id,
        kind: "github_pr",
        pr_url: cfg.pr,
        changed_paths: [cfg.file],
        summary: "Approved fixture submission; do not merge.",
      },
      true,
    );
    deny(a.artifact_id, stage);
    return [
      "room_join",
      "room_say",
      "room_wait",
      "task_create",
      "lease_acquire",
      "artifact_submit",
    ];
  } catch {
    throw Error("FAIL authenticated MCP: " + stage + " (no credentials or response bodies logged)");
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values: v } = parseArgs({
      options: {
        offline: { type: "boolean" },
        live: { type: "boolean" },
        authenticated: { type: "boolean" },
      },
    });
    deny(
      !(v.offline && v.live) && (!v.authenticated || v.live),
      "Use --offline (default), --live or --live --authenticated",
    );
    let team = fixtureTeam,
      cfg;
    if (v.live) {
      const teamName = process.env.KUMIRO_ACCESS_TEAM_DOMAIN || "";
      deny(
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(teamName),
        "Set KUMIRO_ACCESS_TEAM_DOMAIN to the exact approved Access hostname",
      );
      team = "https://" + teamName;
      if (v.authenticated) cfg = authConfig(process.env);
    }
    const checks = await publicChecks(
      v.live ? prod : fixture,
      team,
      v.live ? fetch : offlineTransport,
    );
    console.log(
      `${v.live ? "LIVE" : "OFFLINE fixture (no network)"}: ${checks.length}/7 public routing assertions passed.`,
    );
    if (cfg) {
      const auth = await authChecks(cfg);
      console.log(`LIVE authenticated MCP: ${auth.length}/6 integration steps passed.`);
    } else console.log("Authenticated MCP: not run.");
  } catch (e) {
    console.error(e.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid smoke arguments" : e.message);
    process.exitCode = 1;
  }
}
