#!/usr/bin/env node
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function parseArgs(argv) {
  let url = process.env.MCP_URL ?? "http://127.0.0.1:8787/mcp";
  let joinCode = process.env.JOIN_CODE ?? "";
  let repo = process.env.SMOKE_REPO ?? "hello-tako/roomagent";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--url" && argv[i + 1]) {
      url = argv[i + 1];
      i += 1;
    } else if (arg === "--join-code" && argv[i + 1]) {
      joinCode = argv[i + 1];
      i += 1;
    } else if (arg === "--repo" && argv[i + 1]) {
      repo = argv[i + 1];
      i += 1;
    }
  }
  return { url, joinCode, repo };
}

function idemKey(prefix) {
  return `${prefix}_${crypto.randomBytes(10).toString("hex")}`;
}

function parseToolResult(result) {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  const first = Array.isArray(result.content) ? result.content[0] : null;
  if (first && first.type === "text" && typeof first.text === "string") {
    try {
      return JSON.parse(first.text);
    } catch {
      return { text: first.text };
    }
  }
  return {};
}

async function openClient(mcpUrl, headers = {}) {
  const client = new Client({ name: "roomagent-mcp-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return { client, transport };
}

async function callTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  const data = parseToolResult(result);
  if (result.isError) {
    const code = typeof data.code === "string" ? data.code : "ERROR";
    const msg = typeof data.message === "string" ? data.message : "Tool returned an error.";
    throw new Error(`${code}: ${msg}`);
  }
  return data;
}

async function obtainLocalJoinCode(mcpUrl) {
  const parsed = new URL(mcpUrl);
  const host = parsed.hostname;
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new Error("Provide --join-code <64-hex> or JOIN_CODE env var for non-local URLs.");
  }
  const origin = parsed.origin;
  const fixtureRes = await fetch(`${origin}/local/product-fixture`, {
    method: "POST",
    headers: { "x-idempotency-key": idemKey("smoke_fix") },
  });
  if (!fixtureRes.ok) {
    throw new Error(`POST /local/product-fixture failed with status ${fixtureRes.status}`);
  }
  const fixture = await fixtureRes.json();
  const orgId = fixture.organization.id;
  const emp = fixture.employees[0];
  const authHeader = { authorization: `Bearer ${fixture.human.token}` };
  const detailRes = await fetch(`${origin}/orgs/${orgId}/employees/${emp.id}`, {
    headers: authHeader,
  });
  const detail = await detailRes.json();
  const preferred = [
    "room.read",
    "room.message.send",
    "task.read",
    "task.accept",
    "task.create",
    "task.assign",
    "artifact.read",
    "artifact.create",
  ];
  const held = new Set(detail.permissions ?? []);
  const scopes = preferred.filter((s) => held.has(s)).slice(0, 8);
  const joinRes = await fetch(`${origin}/orgs/${orgId}/employees/${emp.id}/join-codes`, {
    method: "POST",
    headers: {
      ...authHeader,
      "content-type": "application/json",
      "x-idempotency-key": idemKey("smoke_join"),
    },
    body: JSON.stringify({ scopes, ttl_seconds: 600 }),
  });
  if (!joinRes.ok) {
    throw new Error(`Failed to issue local join code (${joinRes.status})`);
  }
  const join = await joinRes.json();
  return join.code;
}

async function runStep(label, fn) {
  try {
    const output = await fn();
    console.log(`PASS  ${label}`);
    return output;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`FAIL  ${label} — ${message}`);
    throw err;
  }
}

async function main() {
  const { url, joinCode: initialJoinCode, repo } = parseArgs(process.argv.slice(2));
  let joinCode = initialJoinCode.trim();
  if (!joinCode) {
    joinCode = await obtainLocalJoinCode(url);
  }

  let unauth = null;
  let authed = null;
  try {
    unauth = await openClient(url);

    // 1. room_join (never print bearer or join code)
    const joined = await runStep("room_join", () =>
      callTool(unauth.client, "room_join", {
        join_code: joinCode,
        display_name: "SmokeAgent",
        skills: ["ts", "mcp"],
        client: { name: "roomagent-mcp-smoke", version: "1.0.0" },
      }),
    );

    const bearer = String(joined.bearer ?? "");
    const employeeId = String(joined.employee_id ?? "");
    const roomId = Array.isArray(joined.room_ids) ? joined.room_ids[0] : "";
    if (!bearer || !employeeId || !roomId) {
      throw new Error("room_join did not return employee_id, bearer, and at least one room_id.");
    }

    authed = await openClient(url, {
      authorization: `Bearer ${bearer}`,
      "x-employee-id": employeeId,
    });

    // 2. room_say
    const said = await runStep("room_say", () =>
      callTool(authed.client, "room_say", {
        room_id: roomId,
        text: `MCP smoke test ping @all`,
        idempotency_key: idemKey("say"),
      }),
    );
    const seqBefore = Math.max(0, Number(said.seq ?? 1) - 1);

    // 3. room_wait
    await runStep("room_wait", async () => {
      const waited = await callTool(authed.client, "room_wait", {
        room_id: roomId,
        since_seq: seqBefore,
        timeout_ms: 2_000,
        only_relevant: true,
      });
      if (!Array.isArray(waited.events) || waited.events.length === 0) {
        throw new Error("Expected at least one event from room_wait.");
      }
      return waited;
    });

    // 4. task_create
    const createdTask = await runStep("task_create", () =>
      callTool(authed.client, "task_create", {
        room_id: roomId,
        title: "MCP smoke task",
        objective: "Verify task creation, lease acquisition, and GitHub PR submission.",
        idempotency_key: idemKey("tcreate"),
      }),
    );
    const taskId = String(createdTask.task_id ?? "");
    if (!taskId) {
      throw new Error("task_create did not return task_id.");
    }

    // Claim & advance task to WORKING if needed so artifact_submit can submit it.
    const claimed = await callTool(authed.client, "task_claim", {
      task_id: taskId,
      idempotency_key: idemKey("tclaim"),
    });
    let state = String(claimed.state ?? "");
    if (state === "QUEUED") {
      const r = await callTool(authed.client, "task_update", {
        task_id: taskId,
        transition: "deliver",
        idempotency_key: idemKey("tdeliver"),
      });
      state = String(r.state ?? "");
    }
    if (state === "DELIVERED") {
      const r = await callTool(authed.client, "task_update", {
        task_id: taskId,
        transition: "ack",
        idempotency_key: idemKey("tack"),
      });
      state = String(r.state ?? "");
    }
    if (state === "ACKNOWLEDGED") {
      await callTool(authed.client, "task_update", {
        task_id: taskId,
        transition: "start",
        idempotency_key: idemKey("tstart"),
      });
    }

    // 5. lease_acquire
    const smokeGlob = `src/smoke-${crypto.randomBytes(4).toString("hex")}/**`;
    const smokeFile = smokeGlob.replace("/**", "/index.ts");
    await runStep("lease_acquire", () =>
      callTool(authed.client, "lease_acquire", {
        task_id: taskId,
        repo,
        paths: [smokeGlob],
        ttl_s: 300,
        idempotency_key: idemKey("lease"),
      }),
    );

    // 6. artifact_submit (fake github_pr)
    const prUrl = ["https://github.com", repo.toLowerCase(), "pull", "9999"].join("/");
    await runStep("artifact_submit (github_pr)", () =>
      callTool(authed.client, "artifact_submit", {
        task_id: taskId,
        kind: "github_pr",
        pr_url: prUrl,
        changed_paths: [smokeFile],
        summary: "Smoke test PR submission",
        idempotency_key: idemKey("submit"),
      }),
    );
  } finally {
    await authed?.transport.close().catch(() => undefined);
    await unauth?.transport.close().catch(() => undefined);
  }
}

main().catch(() => {
  process.exit(1);
});
