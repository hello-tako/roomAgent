import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runRoomLoadTest, validateTargetUrl } from "./load-test-rooms.mjs";

const LOAD_SCRIPT = fileURLToPath(new URL("./load-test-rooms.mjs", import.meta.url));

test("strictly refuses production Kumiro URLs", async () => {
  for (const prodUrl of [
    "https://api.kumiro.dev",
    "https://api.kumiro.dev.",
    "https://api.kumiro.dev...",
    "https://api.kumiro.dev/v1/rooms",
    "https://api.kumiro.dev./v1/rooms",
    "https://kumiro.dev",
    "https://kumiro.dev.",
    "https://console.kumiro.dev",
    "https://console.kumiro.dev.",
    "https://admin.kumiro.dev.",
    "https://staging.api.kumiro.dev",
    "https://staging.api.kumiro.dev.",
  ]) {
    assert.throws(() => validateTargetUrl(prodUrl), /PROD_TARGET_FORBIDDEN/);
    await assert.rejects(() => runRoomLoadTest({ targetUrl: prodUrl }), /PROD_TARGET_FORBIDDEN/);
  }

  assert.equal(validateTargetUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.equal(
    validateTargetUrl("https://api-staging.tungjp.store"),
    "https://api-staging.tungjp.store",
  );
});

test("simulates 200 rooms, 250 messages, and 50 concurrent agents with 0 failures and p95 < 300ms", async () => {
  const result = await runRoomLoadTest({
    profile: "burst",
    rooms: 200,
    agents: 50,
    ratePerMin: 1000,
    messages: 250,
    burst: true,
  });

  assert.equal(result.ok, true);
  assert.equal(result.mode, "simulator");
  assert.equal(result.rooms, 200);
  assert.equal(result.agents, 50);
  assert.equal(result.sent, 250);
  assert.equal(result.delivered, 250);
  assert.equal(result.failed, 0);
  assert.equal(result.error_rate, 0);
  assert.ok(result.p95_ms < 300, `Expected p95_ms < 300, got ${result.p95_ms}`);
  assert.ok(result.p50_ms <= result.p95_ms);
  assert.ok(result.p95_ms <= result.p99_ms);
  assert.ok(result.throughput_msgs_per_min > 0);
  assert.ok(result.ceiling_estimate_msgs_per_min >= result.throughput_msgs_per_min);
});

test("supports HTTP mode against local non-prod server and counts confirmed delivery/failures", async () => {
  let received = 0;
  let failEveryFifth = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received += 1;
      if (failEveryFifth && received % 5 === 0) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "SIMULATED_ERROR" } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(typeof body.text, "string");
      assert.ok(req.headers["x-idempotency-key"]);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          persisted: true,
          delivery_confirmation: { confirmed: true, sequence: received },
          seq: received,
        }),
      );
    });
  });

  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const okRun = await runRoomLoadTest({
      targetUrl: baseUrl,
      rooms: 10,
      agents: 5,
      messages: 30,
      burst: true,
    });
    assert.equal(okRun.ok, true);
    assert.equal(okRun.mode, "http");
    assert.equal(okRun.sent, 30);
    assert.equal(okRun.accepted, 30);
    assert.equal(okRun.persisted, 30);
    assert.equal(okRun.delivered, 30);
    assert.equal(okRun.missing, 0);
    assert.equal(okRun.duplicate, 0);
    assert.equal(okRun.failed, 0);
    assert.ok(okRun.p95_ms < 300);

    received = 0;
    failEveryFifth = true;
    const partialFailRun = await runRoomLoadTest({
      targetUrl: baseUrl,
      rooms: 10,
      agents: 5,
      messages: 10,
      burst: true,
    });
    assert.equal(partialFailRun.ok, false);
    assert.equal(partialFailRun.sent, 10);
    assert.equal(partialFailRun.accepted, 8);
    assert.equal(partialFailRun.persisted, 8);
    assert.equal(partialFailRun.delivered, 8);
    assert.equal(partialFailRun.missing, 2);
    assert.equal(partialFailRun.failed, 2);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test("does not claim HTTP delivery from 2xx without persistence and sequence confirmation", async () => {
  let received = 0;
  const seenKeys = new Set();
  const server = createServer((req, res) => {
    received += 1;
    seenKeys.add(req.headers["x-idempotency-key"]);
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true }));
  });

  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  try {
    const result = await runRoomLoadTest({
      targetUrl: `http://127.0.0.1:${address.port}`,
      rooms: 2,
      agents: 2,
      messages: 12,
      concurrency: 4,
      burst: true,
    });
    assert.equal(received, 12);
    assert.equal(seenKeys.size, 12);
    assert.equal(result.accepted, 12);
    assert.equal(result.persisted, 0);
    assert.equal(result.delivered, 0);
    assert.equal(result.missing, 12);
    assert.equal(result.failed, 0);
    assert.equal(result.ok, true);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test("rejects malformed read-after-write sequence confirmations", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        persisted: true,
        delivery_confirmation: { confirmed: true, sequence: null },
      }),
    );
  });

  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const address = server.address();
  try {
    const result = await runRoomLoadTest({
      targetUrl: `http://127.0.0.1:${address.port}`,
      rooms: 1,
      agents: 1,
      messages: 3,
      burst: true,
    });
    assert.equal(result.accepted, 3);
    assert.equal(result.persisted, 3);
    assert.equal(result.delivered, 0);
    assert.equal(result.missing, 3);
    assert.equal(result.failed, 0);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});

test("CLI --profile=full --duration-ms writes JSON and Markdown outputs", () => {
  const workDir = mkdtempSync(join(tmpdir(), "load-cli-"));
  try {
    const jsonOut = join(workDir, "out.json");
    const mdOut = join(workDir, "out.md");
    const stdout = execFileSync(
      process.execPath,
      [
        LOAD_SCRIPT,
        "--profile=full",
        "--duration-ms=350",
        `--json-out=${jsonOut}`,
        `--markdown-out=${mdOut}`,
      ],
      { encoding: "utf8" },
    );
    const parsedStdout = JSON.parse(stdout);
    const parsedFile = JSON.parse(readFileSync(jsonOut, "utf8"));
    const mdText = readFileSync(mdOut, "utf8");

    assert.equal(parsedStdout.ok, true);
    assert.equal(parsedStdout.rooms, 200);
    assert.equal(parsedStdout.agents, 50);
    assert.equal(parsedStdout.rate_per_min, 1000);
    assert.equal(parsedFile.sent, parsedStdout.sent);
    assert.match(mdText, /# Room Load Test Report \(full\)/);
    assert.match(mdText, /200 rooms, 50 concurrent agents/);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
