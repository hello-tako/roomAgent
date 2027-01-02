#!/usr/bin/env node
// Smoke test for the API rate limiter: sends GET requests and expects a 429 with Retry-After.
// Requires Node >= 22, no dependencies.
import { parseArgs } from "node:util";

const MAX_REQUESTS = 300;
const MAX_CONCURRENCY = 50;
const TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const USAGE = `Cách dùng:
  node scripts/smoke-rate-limit.mjs --base-url <url> [tuỳ chọn]

Tuỳ chọn:
  --base-url <url>   Đích cần kiểm (hoặc env SMOKE_BASE_URL). Bắt buộc, trừ --help/--dry-run.
  --path <path>      Đường dẫn GET (mặc định "/"). Middleware bỏ qua /health, /healthz, /admin*.
  --requests <n>     Số request (mặc định 130, trần cứng ${MAX_REQUESTS}).
  --concurrency <n>  Số request song song (mặc định 10, trần ${MAX_CONCURRENCY}).
  --dry-run          In kế hoạch, không gửi request.
  --help             In trợ giúp.

Env:
  SMOKE_BEARER       Bearer token (tuỳ chọn). Không nhận qua argv, không in ra.

Exit code:
  0  có ít nhất một response 429 kèm header Retry-After
  1  không có response nào như vậy (thử --requests 300 nếu 130 request rơi vào 2 cửa sổ đếm)
  2  sai cách dùng, hoặc mọi request đều lỗi mạng

CẢNH BÁO: script tạo tải thật tới ngưỡng rate limit theo IP/token, nên IP/token đang dùng
có thể bị chặn tạm thời. Chạy trên staging trước. Chỉ chạy trên prod sau khi chủ đã deploy.`;

class UsageError extends Error {}

function readOptions() {
  try {
    return parseArgs({
      options: {
        help: { type: "boolean" },
        "dry-run": { type: "boolean" },
        "base-url": { type: "string" },
        path: { type: "string", default: "/" },
        requests: { type: "string", default: "130" },
        concurrency: { type: "string", default: "10" },
      },
    }).values;
  } catch {
    // Node's own message echoes the offending argument, which could be a pasted token.
    throw new UsageError("đối số không hợp lệ. Token chỉ nhận qua env SMOKE_BEARER.");
  }
}

function toCount(value, name, max) {
  if (!/^\d+$/.test(value) || Number(value) < 1) {
    throw new UsageError(`${name} phải là số nguyên >= 1.`);
  }
  if (Number(value) > max) console.error(`${name} vượt trần, dùng ${max}.`);
  return Math.min(Number(value), max);
}

function buildTarget(baseUrl, path) {
  const base = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  const isHttp = base?.protocol === "http:" || base?.protocol === "https:";
  if (!isHttp || base.username || base.password || base.search || base.hash) {
    throw new UsageError("base URL phải là http(s), không kèm user:password, query hay fragment.");
  }
  // Plain concatenation keeps a base path prefix and never lets --path change the host.
  return new URL(`${base.href.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`);
}

async function sendOne(url, headers) {
  try {
    const response = await fetch(url, {
      method: "GET",
      headers,
      redirect: "manual", // one request each, and the token is never forwarded
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => {});
    return { status: response.status, retryAfter: response.headers.get("retry-after") };
  } catch (error) {
    // Keep only the error code: full messages can echo header values such as the token.
    return { status: null, error: error?.cause?.code ?? error?.name ?? "Error" };
  }
}

async function sendAll(url, headers, total, concurrency) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < total) {
      const index = next++;
      results[index] = await sendOne(url, headers);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, total) }, worker));
  return results;
}

function summarize(results) {
  const counts = {};
  for (const { status, error } of results) {
    const key = status ?? `lỗi mạng ${error}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  console.log(`Số request: ${results.length}`);
  console.log(
    `Status: ${Object.entries(counts)
      .map(([key, n]) => `${key}=${n}`)
      .join(", ")}`,
  );
  const first = results.findIndex((r) => r.status === 429);
  console.log(
    first === -1
      ? "429 đầu tiên: không có"
      : `429 đầu tiên: request #${first + 1}, Retry-After: ${results[first].retryAfter ?? "(không có)"}`,
  );
  if (results.every((r) => r.status === null)) return 2;
  return results.some((r) => r.status === 429 && r.retryAfter !== null) ? 0 : 1;
}

async function main() {
  let options;
  try {
    options = readOptions();
  } catch (error) {
    console.error(error.message);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  try {
    const baseUrl = options["base-url"] ?? process.env.SMOKE_BASE_URL;
    if (!baseUrl) throw new UsageError("thiếu --base-url (hoặc env SMOKE_BASE_URL).");
    const url = buildTarget(baseUrl, options.path);
    const requests = toCount(options.requests, "--requests", MAX_REQUESTS);
    const concurrency = toCount(options.concurrency, "--concurrency", MAX_CONCURRENCY);
    const headers = process.env.SMOKE_BEARER
      ? { authorization: `Bearer ${process.env.SMOKE_BEARER}` }
      : {};
    console.log(
      `Đích: ${url.origin}${url.pathname} · ${requests} GET · song song ${concurrency}` +
        (LOOPBACK_HOSTS.has(url.hostname) ? " · loopback" : ""),
    );
    if (options["dry-run"]) {
      console.log("Dry-run: không gửi request nào.");
      return 0;
    }
    return summarize(await sendAll(url, headers, requests, concurrency));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return 2;
    }
    throw error;
  }
}

process.exitCode = await main();
