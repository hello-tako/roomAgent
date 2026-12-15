import { randomBytes, randomUUID } from "node:crypto";
import { collectSecretValues, getConfigSecrets, redactSecrets } from "./config.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;

export class SanitizedApiError extends Error {
  constructor(
    code,
    message,
    { status = null, method = null, path = null, errorCode = null, retryAfterMs = null } = {},
  ) {
    super(message);
    this.name = "SanitizedApiError";
    this.code = code;
    this.status = status;
    this.method = method;
    this.path = path;
    this.errorCode = errorCode;
    this.retryAfterMs = retryAfterMs;
  }

  toJSON() {
    return {
      name: this.name,
      code: this.code,
      status: this.status,
      method: this.method,
      path: this.path,
      errorCode: this.errorCode,
      message: this.message,
    };
  }
}

export function makeIdempotencyKey(prefix = "g7") {
  const safePrefix = String(prefix)
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .slice(0, 48);
  return `${safePrefix}_${randomBytes(6).toString("hex")}`.slice(0, 80);
}

function safeErrorCode(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^[A-Za-z0-9_.-]{1,64}$/.test(trimmed) ? trimmed : null;
}

function parseSseJsonRpc(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  let last = null;
  for (const line of lines) {
    const match = /^data:\s?(.*)$/.exec(line);
    if (!match) continue;
    const payload = match[1].trim();
    if (!payload) continue;
    try {
      last = JSON.parse(payload);
    } catch {
      // Skip malformed frames; final check validates shape.
    }
  }
  return last;
}

function extractMcpStructured(result) {
  if (!result || typeof result !== "object") return {};
  if (
    result.structuredContent &&
    typeof result.structuredContent === "object" &&
    !Array.isArray(result.structuredContent)
  ) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (
        item &&
        typeof item === "object" &&
        item.type === "text" &&
        typeof item.text === "string"
      ) {
        try {
          const parsed = JSON.parse(item.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
          }
        } catch {
          return { message: item.text };
        }
      }
    }
  }
  return {};
}

export function createApiClient(config, opts = {}) {
  const fetchImpl = opts.fetch ?? fetch;
  const apiUrl = config.apiUrl;
  const origin = new URL(apiUrl).origin;
  const configSecrets = getConfigSecrets(config);
  const dynamicSecrets = new Set(collectSecretValues(config));

  function registerSecret(value) {
    if (typeof value === "string" && value.length >= 6) {
      dynamicSecrets.add(value);
    }
  }

  function sanitize(text) {
    return redactSecrets(text, [...dynamicSecrets]);
  }

  function extraAuthHeaders() {
    const headers = {};
    if (configSecrets.cfAccessClientId) {
      headers["CF-Access-Client-Id"] = configSecrets.cfAccessClientId;
    }
    if (configSecrets.cfAccessClientSecret) {
      headers["CF-Access-Client-Secret"] = configSecrets.cfAccessClientSecret;
    }
    return headers;
  }

  function buildHeaders({ token, employeeId, idempotencyKey, hasBody, accept } = {}) {
    const headers = {
      ...extraAuthHeaders(),
      accept: accept ?? "application/json",
    };
    if (token) {
      registerSecret(token);
      headers.authorization = `Bearer ${token}`;
    }
    if (employeeId) {
      headers["x-employee-id"] = employeeId;
    }
    if (idempotencyKey) {
      headers["x-idempotency-key"] = idempotencyKey;
    }
    if (hasBody) {
      headers["content-type"] = "application/json";
    }
    return headers;
  }

  async function rawFetch(
    method,
    path,
    { headers, body, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {},
  ) {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new SanitizedApiError("INVALID_PATH", "Request path must start with '/'.");
    }
    const target = new URL(path, apiUrl);
    if (target.origin !== origin) {
      throw new SanitizedApiError("ORIGIN_MISMATCH", "Target origin mismatch.");
    }
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

    try {
      const response = await fetchImpl(target.toString(), {
        method,
        headers,
        body,
        redirect: "error",
        signal: combinedSig,
      });
      if (response.redirected) {
        throw new SanitizedApiError(
          "REDIRECT_BLOCKED",
          `${method} ${target.pathname} redirected.`,
          {
            status: response.status,
            method,
            path: target.pathname,
          },
        );
      }
      return response;
    } catch (err) {
      if (err instanceof SanitizedApiError) throw err;
      const isTimeout = timeoutSig.aborted || err?.name === "TimeoutError";
      const isAbort = Boolean(signal?.aborted) || err?.name === "AbortError";
      const code = isAbort ? "REQUEST_ABORTED" : isTimeout ? "REQUEST_TIMEOUT" : "NETWORK_ERROR";
      throw new SanitizedApiError(code, `${method} ${target.pathname} failed (${code}).`, {
        method,
        path: target.pathname,
      });
    }
  }

  async function requestJson(
    method,
    path,
    {
      token = configSecrets.humanToken,
      employeeId = null,
      body = undefined,
      idempotencyKey = null,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      signal = null,
      allowStatuses = [],
    } = {},
  ) {
    const response = await rawFetch(method, path, {
      headers: buildHeaders({
        token,
        employeeId,
        idempotencyKey,
        hasBody: body !== undefined,
      }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs,
      signal,
    });

    const pathname = new URL(path, apiUrl).pathname;
    const rawText = await response.text().catch(() => "");
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }

    if (!response.ok && !allowStatuses.includes(response.status)) {
      const errCode = safeErrorCode(data?.error?.code) ?? `HTTP_${response.status}`;
      const rawMsg = typeof data?.error?.message === "string" ? data.error.message : "";
      const detail = rawMsg ? `: ${sanitize(rawMsg).slice(0, 140)}` : "";
      throw new SanitizedApiError(
        errCode,
        `${method} ${pathname} failed (${response.status} ${errCode})${detail}`,
        {
          status: response.status,
          method,
          path: pathname,
          errorCode: errCode,
        },
      );
    }

    return { status: response.status, data };
  }

  async function callMcpTool(
    name,
    args = {},
    { token = null, employeeId = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {},
  ) {
    const rpcPayload = {
      jsonrpc: "2.0",
      id: `g7_${randomUUID()}`,
      method: "tools/call",
      params: { name, arguments: args },
    };
    const response = await rawFetch("POST", "/mcp", {
      headers: buildHeaders({
        token,
        employeeId,
        hasBody: true,
        accept: "application/json, text/event-stream",
      }),
      body: JSON.stringify(rpcPayload),
      timeoutMs,
      signal,
    });

    const rawText = await response.text().catch(() => "");
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const parsed =
      contentType === "text/event-stream"
        ? parseSseJsonRpc(rawText)
        : (() => {
            try {
              return rawText ? JSON.parse(rawText) : null;
            } catch {
              return null;
            }
          })();

    if (!response.ok) {
      const errCode = safeErrorCode(parsed?.error?.data?.code) ?? `HTTP_${response.status}`;
      throw new SanitizedApiError(errCode, `MCP ${name} failed (${response.status} ${errCode}).`, {
        status: response.status,
        method: "POST",
        path: "/mcp",
        errorCode: errCode,
      });
    }

    if (parsed?.error) {
      const errCode =
        safeErrorCode(parsed.error?.data?.code) ?? `RPC_${String(parsed.error.code ?? "ERROR")}`;
      const msg = sanitize(parsed.error.message ?? "MCP error").slice(0, 140);
      throw new SanitizedApiError(errCode, `MCP ${name} error (${errCode}): ${msg}`, {
        status: response.status,
        method: "POST",
        path: "/mcp",
        errorCode: errCode,
      });
    }

    const result = parsed?.result;
    const structured = extractMcpStructured(result);
    if (result?.isError) {
      const errCode = safeErrorCode(structured.code) ?? "MCP_TOOL_ERROR";
      const msg = sanitize(structured.message ?? "MCP tool failed").slice(0, 140);
      const retryAfterMs =
        typeof structured.retry_after_ms === "number" ? structured.retry_after_ms : null;
      throw new SanitizedApiError(errCode, `MCP ${name} rejected (${errCode}): ${msg}`, {
        status: response.status,
        method: "POST",
        path: "/mcp",
        errorCode: errCode,
        retryAfterMs,
      });
    }

    if (name === "room_join") {
      if (typeof structured.bearer === "string") registerSecret(structured.bearer);
      if (typeof structured.session?.bearer === "string") registerSecret(structured.session.bearer);
    }

    return structured;
  }

  return {
    apiUrl,
    extraAuthHeaders,
    registerSecret,
    sanitize,
    requestJson,
    callMcpTool,

    async getRoomSnapshot(orgId, roomId) {
      const { data } = await requestJson("GET", `/orgs/${orgId}/rooms/${roomId}/snapshot`);
      return data;
    },

    async getEmployee(orgId, empId) {
      const { status, data } = await requestJson("GET", `/orgs/${orgId}/employees/${empId}`, {
        allowStatuses: [404],
      });
      return status === 404 ? null : data;
    },

    async createEmployee(orgId, displayName) {
      const { data } = await requestJson("POST", `/orgs/${orgId}/employees`, {
        body: { display_name: displayName },
        idempotencyKey: makeIdempotencyKey("emp"),
      });
      return data;
    },

    async assignEmployeeRole(orgId, empId, roleCode = "employee") {
      const { data } = await requestJson("POST", `/orgs/${orgId}/employees/${empId}/roles`, {
        body: { role_code: roleCode },
        idempotencyKey: makeIdempotencyKey("role"),
      });
      return data;
    },

    async createRuntimeBinding(
      orgId,
      empId,
      { runtime_type = "API", adapter_type = "webhook", external_ref = null } = {},
    ) {
      const { data } = await requestJson(
        "POST",
        `/orgs/${orgId}/employees/${empId}/runtime-bindings`,
        {
          body: { runtime_type, adapter_type, external_ref },
          idempotencyKey: makeIdempotencyKey("bind"),
        },
      );
      return data;
    },

    async addRoomMember(orgId, roomId, empId) {
      const { data } = await requestJson("POST", `/orgs/${orgId}/rooms/${roomId}/members`, {
        body: { employee_id: empId },
        idempotencyKey: makeIdempotencyKey("mem"),
      });
      return data;
    },

    async mintBotPat({ orgId, employeeId, run, mode, scopes, expiresInDays = 1 }) {
      const { data } = await requestJson("POST", `/orgs/${orgId}/tokens`, {
        body: {
          employee_id: employeeId,
          name: `g7-agents-${run}-${mode}`.slice(0, 80),
          scopes,
          expires_in_days: expiresInDays,
        },
      });
      if (typeof data?.token === "string") {
        registerSecret(data.token);
      }
      return data;
    },

    async listTokens(orgId) {
      const { data } = await requestJson("GET", `/orgs/${orgId}/tokens`);
      return Array.isArray(data?.tokens) ? data.tokens : [];
    },

    async revokeToken(orgId, tokenId) {
      const { status, data } = await requestJson("DELETE", `/orgs/${orgId}/tokens/${tokenId}`, {
        allowStatuses: [404],
      });
      return status === 404 ? { id: tokenId, revoked: false, not_found: true } : data;
    },

    async issueJoinCode({
      orgId,
      employeeId,
      scopes = ["room.read", "room.message.send"],
      ttlSeconds = 300,
    }) {
      const { data } = await requestJson(
        "POST",
        `/orgs/${orgId}/employees/${employeeId}/join-codes`,
        {
          body: { scopes, ttl_seconds: ttlSeconds },
          idempotencyKey: makeIdempotencyKey("join"),
        },
      );
      if (typeof data?.code === "string") {
        registerSecret(data.code);
      }
      return data;
    },

    async listSessions(orgId, empId) {
      const { status, data } = await requestJson(
        "GET",
        `/orgs/${orgId}/employees/${empId}/sessions`,
        { allowStatuses: [404] },
      );
      if (status === 404) return [];
      return Array.isArray(data?.sessions) ? data.sessions : [];
    },

    async revokeSession(orgId, empId, sessionId) {
      const { status, data } = await requestJson(
        "POST",
        `/orgs/${orgId}/employees/${empId}/sessions/${sessionId}/revocation`,
        {
          body: {},
          idempotencyKey: makeIdempotencyKey("srev"),
          allowStatuses: [404],
        },
      );
      return status === 404 ? { session_id: sessionId, revoked: false, not_found: true } : data;
    },

    async listPushTargets(orgId, empId) {
      const { status, data } = await requestJson(
        "GET",
        `/orgs/${orgId}/agents/${empId}/push-targets`,
        { allowStatuses: [404] },
      );
      if (status === 404) return [];
      return Array.isArray(data?.targets) ? data.targets : [];
    },

    async registerPushTarget(orgId, empId, { kind = "webhook", url }) {
      const { data } = await requestJson("POST", `/orgs/${orgId}/agents/${empId}/push-targets`, {
        body: { kind, url },
      });
      if (typeof data?.signing_secret === "string") {
        registerSecret(data.signing_secret);
      }
      return data;
    },

    async deletePushTarget(orgId, empId, targetId) {
      const { status, data } = await requestJson(
        "DELETE",
        `/orgs/${orgId}/agents/${empId}/push-targets/${targetId}`,
        { allowStatuses: [404] },
      );
      return status === 404 ? { ok: false, id: targetId, not_found: true } : data;
    },

    async getRunner(orgId, empId) {
      const { status, data } = await requestJson("GET", `/orgs/${orgId}/agents/${empId}/runner`, {
        allowStatuses: [404],
      });
      return status === 404 ? null : data;
    },

    async putRunner(orgId, empId, payload) {
      if (typeof payload?.api_key === "string") {
        registerSecret(payload.api_key);
      }
      const { data } = await requestJson("PUT", `/orgs/${orgId}/agents/${empId}/runner`, {
        body: payload,
      });
      return data;
    },

    async deleteRunner(orgId, empId) {
      const { status, data } = await requestJson(
        "DELETE",
        `/orgs/${orgId}/agents/${empId}/runner`,
        { allowStatuses: [404] },
      );
      return status === 404 ? { ok: false, employee_id: empId, not_found: true } : data;
    },

    async postRoomHeartbeat(roomId, token, payload) {
      const { data } = await requestJson("POST", `/v1/rooms/${roomId}/heartbeat`, {
        token,
        body: payload,
      });
      return data;
    },

    async ackRoomDelivery(roomId, seq, token, { status, detail = undefined }) {
      const { data } = await requestJson("POST", `/v1/rooms/${roomId}/deliveries/${seq}/ack`, {
        token,
        body: detail !== undefined ? { status, detail } : { status },
      });
      return data;
    },

    async postRoomMessage(roomId, token, { body, reply_to_seq, idempotencyKey }) {
      const payload = {
        body,
        ...(reply_to_seq !== undefined ? { reply_to_seq } : {}),
      };
      const { data } = await requestJson("POST", `/v1/rooms/${roomId}/messages`, {
        token,
        body: payload,
        idempotencyKey: idempotencyKey ?? makeIdempotencyKey("msg"),
      });
      return data;
    },
  };
}

export async function ensureAgentMembership(
  client,
  { orgId, roomId, employeeId, mode, memberSet = null },
) {
  const emp = await client.getEmployee(orgId, employeeId);
  if (!emp) {
    throw new SanitizedApiError("AGENT_NOT_FOUND", `Employee ${employeeId} (${mode}) not found.`);
  }
  if (emp.status !== "active") {
    throw new SanitizedApiError(
      "AGENT_SUSPENDED",
      `Employee ${employeeId} (${mode}) is suspended.`,
    );
  }

  const roles = Array.isArray(emp.roles) ? emp.roles : [];
  const perms = new Set(Array.isArray(emp.permissions) ? emp.permissions : []);
  const hasEmployeeRole = roles.some((r) => r?.code === "employee");
  const hasRoomPerms = perms.has("room.read") && perms.has("room.message.send");
  if (
    !hasEmployeeRole &&
    (roles.length === 0 || (Array.isArray(emp.permissions) && !hasRoomPerms))
  ) {
    await client.assignEmployeeRole(orgId, employeeId, "employee");
  }

  const bindings = Array.isArray(emp.runtime_bindings) ? emp.runtime_bindings : [];
  if (!bindings.some((b) => b.status === "active")) {
    await client.createRuntimeBinding(orgId, employeeId, {
      runtime_type: "API",
      adapter_type: "webhook",
      external_ref: null,
    });
  }

  if (!memberSet || !memberSet.has(employeeId)) {
    await client.addRoomMember(orgId, roomId, employeeId);
    memberSet?.add(employeeId);
  }

  return employeeId;
}

export async function provisionMissingAgents(client, { orgId, roomId, run, agents, modes }) {
  const snapshot = await client.getRoomSnapshot(orgId, roomId);
  const memberSet = new Set(
    Array.isArray(snapshot?.members) ? snapshot.members.map((m) => m.employee_id) : [],
  );

  const resolved = { ...agents };
  for (const mode of modes) {
    if (resolved[mode]) {
      await ensureAgentMembership(client, {
        orgId,
        roomId,
        employeeId: resolved[mode],
        mode,
        memberSet,
      });
      continue;
    }

    const displayName = `g7-${mode}-${run.slice(-8)}`.slice(0, 40);
    const created = await client.createEmployee(orgId, displayName);
    const employeeId = created?.id;
    if (typeof employeeId !== "string" || !employeeId.startsWith("emp_")) {
      throw new SanitizedApiError(
        "PROVISION_FAILED",
        `Failed to create employee for mode '${mode}'.`,
      );
    }
    await client.assignEmployeeRole(orgId, employeeId, "employee");
    await client.createRuntimeBinding(orgId, employeeId, {
      runtime_type: "API",
      adapter_type: "webhook",
      external_ref: null,
    });
    await client.addRoomMember(orgId, roomId, employeeId);
    memberSet.add(employeeId);
    resolved[mode] = employeeId;
  }

  return resolved;
}
