import { chmod, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * V14 P5 (lane E2): RFC 8628 device-flow pairing client for `kumiro pair`.
 * Talks to the existing /oauth/mcp/device + /oauth/mcp/token endpoints.
 * Reached only through the unified CLI (flag KUMIRO_V14_UNIFIED_CLI=1).
 */

export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const DEFAULT_PAIR_CLIENT_ID = "kumiro-cli";

export interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
  room_id?: string;
}

export interface PairTokens {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

export interface PairDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onCode?: (code: DeviceCodeResponse) => void;
}

export interface PairOptions {
  baseUrl: string;
  clientId?: string;
  roomId?: string;
  scope?: string;
}

export class PairError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PairError";
  }
}

function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

async function postForm(
  f: typeof fetch,
  url: string,
  params: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(params).toString(),
  });
  const body = await res
    .json()
    .then((v) => v as Record<string, unknown>)
    .catch(() => ({}) as Record<string, unknown>);
  return { status: res.status, body };
}

export async function requestDeviceCode(
  opts: PairOptions,
  f: typeof fetch = fetch,
): Promise<DeviceCodeResponse> {
  const params: Record<string, string> = { client_id: opts.clientId ?? DEFAULT_PAIR_CLIENT_ID };
  if (opts.roomId) params.room_id = opts.roomId;
  if (opts.scope) params.scope = opts.scope;
  const { status, body } = await postForm(f, endpoint(opts.baseUrl, "/oauth/mcp/device"), params);
  if (
    status !== 200 ||
    typeof body.device_code !== "string" ||
    typeof body.user_code !== "string"
  ) {
    throw new PairError(
      String(body.error ?? "device_request_failed"),
      String(body.error_description ?? `Device authorization failed (HTTP ${status}).`),
    );
  }
  return body as unknown as DeviceCodeResponse;
}

export async function pollForTokens(
  opts: PairOptions,
  code: DeviceCodeResponse,
  deps: PairDeps = {},
): Promise<PairTokens> {
  const f = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + code.expires_in * 1000;
  let intervalMs = Math.max(1, code.interval ?? 5) * 1000;
  for (;;) {
    await sleep(intervalMs);
    if (now() >= deadline) throw new PairError("expired_token", "Pairing code expired.");
    const { status, body } = await postForm(f, endpoint(opts.baseUrl, "/oauth/mcp/token"), {
      grant_type: DEVICE_GRANT_TYPE,
      client_id: opts.clientId ?? DEFAULT_PAIR_CLIENT_ID,
      device_code: code.device_code,
    });
    if (status === 200 && typeof body.access_token === "string")
      return body as unknown as PairTokens;
    const err = String(body.error ?? "");
    if (err === "authorization_pending") continue;
    if (err === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    throw new PairError(
      err || "token_request_failed",
      String(body.error_description ?? `Token request failed (HTTP ${status}).`),
    );
  }
}

export async function pairDevice(opts: PairOptions, deps: PairDeps = {}): Promise<PairTokens> {
  const code = await requestDeviceCode(opts, deps.fetch);
  deps.onCode?.(code);
  return pollForTokens(opts, code, deps);
}

export function defaultCredentialsPath(env: Record<string, string | undefined>): string {
  const dir = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config");
  return join(dir, "kumiro", "pair.json");
}

/** Serialized form stored for `kumiro pair`, identical for the file and the keychain. */
export function serializeTokens(tokens: PairTokens): string {
  return `${JSON.stringify(tokens, null, 2)}\n`;
}

/** Writes tokens with owner-only permissions. The keychain path (E3) lives in kumiro-cli. */
export async function saveTokensFile(path: string, tokens: PairTokens): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, serializeTokens(tokens), { mode: 0o600 });
  await chmod(path, 0o600);
}
