#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const apiDir = path.join(rootDir, "apps", "api");
const webDir = path.join(rootDir, "apps", "web");

const API_URL = "http://127.0.0.1:8787";
const WEB_URL = "http://127.0.0.1:5173";

const PREFERRED_SCOPES = [
  "room.read",
  "room.message.send",
  "task.read",
  "task.accept",
  "task.create",
  "artifact.read",
  "artifact.create",
  "artifact.review",
  "task.assign",
  "artifact.modify",
];

function idemKey(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString("hex")}`;
}

async function waitForUrl(url, label, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      if (res.ok) {
        return;
      }
    } catch {
      // server starting
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(`Timed out waiting for ${label} at ${url}`);
}

async function jsonPost(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`POST ${url} failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function jsonGet(url, headers = {}) {
  const res = await fetch(url, { headers });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`GET ${url} failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

function runMigrations() {
  console.log("[demo:local] Applying local D1 migrations...");
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "ai-company-os",
      "--local",
      "--config",
      "wrangler.local.jsonc",
    ],
    {
      cwd: apiDir,
      stdio: "inherit",
      env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
    },
  );
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

async function main() {
  runMigrations();

  console.log("[demo:local] Starting API (wrangler dev) and Web Console (vite)...");
  const apiChild = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      "--config",
      "wrangler.local.jsonc",
      "--port",
      "8787",
      "--ip",
      "127.0.0.1",
      "--local",
    ],
    {
      cwd: apiDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    },
  );

  const webChild = spawn("pnpm", ["exec", "vite", "--host", "127.0.0.1", "--port", "5173"], {
    cwd: webDir,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, VITE_LOCAL_FIXTURE: "true" },
  });

  const children = [apiChild, webChild];
  const shutdown = () => {
    for (const child of children) {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  };
  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });

  apiChild.stderr.on("data", (chunk) => {
    const line = chunk.toString();
    if (line.toLowerCase().includes("error")) {
      process.stderr.write(`[api] ${line}`);
    }
  });
  webChild.stderr.on("data", (chunk) => {
    const line = chunk.toString();
    if (line.toLowerCase().includes("error")) {
      process.stderr.write(`[web] ${line}`);
    }
  });

  try {
    await waitForUrl(`${API_URL}/health`, "API");
    await waitForUrl(WEB_URL, "Web Console");

    const fixture = await jsonPost(`${API_URL}/local/product-fixture`, undefined, {
      "x-idempotency-key": idemKey("demo_fixture"),
    });
    const orgId = fixture.organization.id;
    const humanAuth = { authorization: `Bearer ${fixture.human.token}` };
    const employees = (fixture.employees ?? []).slice(0, 2);

    const issued = [];
    for (const emp of employees) {
      const detail = await jsonGet(`${API_URL}/orgs/${orgId}/employees/${emp.id}`, humanAuth);
      const held = new Set(detail.permissions ?? []);
      const scopes = PREFERRED_SCOPES.filter((s) => held.has(s)).slice(0, 8);
      const join = await jsonPost(
        `${API_URL}/orgs/${orgId}/employees/${emp.id}/join-codes`,
        { scopes, ttl_seconds: 600 },
        { ...humanAuth, "x-idempotency-key": idemKey("demo_join") },
      );
      issued.push({
        displayName: emp.display_name,
        employeeId: emp.id,
        role: emp.role,
        code: join.code,
        expiresAt: join.expires_at,
      });
    }

    console.log("");
    console.log("============================================================");
    console.log("RoomAgent Local Demo Ready");
    console.log("============================================================");
    console.log(`Console URL : ${WEB_URL}`);
    console.log(`MCP URL     : ${API_URL}/mcp`);
    console.log(`Org         : ${fixture.organization.name} (${orgId})`);
    if (fixture.rooms?.[0]) {
      console.log(`Default Room: ${fixture.rooms[0].name} (${fixture.rooms[0].id})`);
    }
    console.log("");
    console.log("One-time Agent Join Codes (valid 10 min):");
    for (let i = 0; i < issued.length; i += 1) {
      const item = issued[i];
      console.log(`  Agent ${i + 1} (${item.displayName} / ${item.role}):`);
      console.log(`    JOIN_CODE=${item.code}`);
    }
    console.log("");
    console.log("Quick smoke test in another terminal:");
    if (issued[0]) {
      console.log(
        `  node scripts/mcp-smoke.mjs --url ${API_URL}/mcp --join-code ${issued[0].code}`,
      );
    }
    console.log("Press Ctrl+C to stop both servers.");
    console.log("============================================================");
  } catch (err) {
    console.error("[demo:local] Failed to start:", err instanceof Error ? err.message : err);
    shutdown();
    process.exit(1);
  }

  await new Promise(() => {
    // Keep process alive until SIGINT/SIGTERM
  });
}

void main();
