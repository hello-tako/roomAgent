import { isId } from "@ai-company/domain";

// Protocol traffic only. No access to legacy dispatch, network, tenant content or credentials.
const versionKey = "io.modelcontextprotocol/protocolVersion";
export const MODERN_MCP_REVISION = "2026-07-28";
// Each advertised revision is exercised by initialize against the actual local Worker.
const legacyVersions = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
] as const;
const knownToLegacySdk = new Set<string>(legacyVersions);
const dateVersion = /^\d{4}-\d{2}-\d{2}$/;
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface Gate {
  /** Off unless the trusted host explicitly opts in. */
  enabled: boolean;
  /** Result of existing origin checks, not an origin supplied by an agent. */
  originAllowed: boolean;
  /** Verified, active employee session; discovery confers no tool permissions. */
  authorized: boolean;
  /** Second opt-in: derived by the host from this request's verified employee session, never RPC input. */
  readOnlyIdentity?: { orgId: string; employeeId: string };
  headers: Pick<Headers, "get">;
  /** Already size-limited and parsed by POST /mcp. No body read or clone here. */
  rpc: unknown;
}

function error(
  id: string | number | null,
  status: number,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): Response {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } },
    {
      status,
      headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    },
  );
}

/**
 * Returns null for the unchanged legacy path. A Response is final and MUST NOT
 * be forwarded to the SDK. Pass gate booleans only from trusted router state.
 */
export function gateModernMcpRequest(input: Gate): Response | null {
  if (!input.enabled || !obj(input.rpc)) return null;
  const rpc = input.rpc;
  const method = rpc.method;
  const params = obj(rpc.params) ? rpc.params : null;
  const meta = params && obj(params._meta) ? params._meta : null;
  const hasModernMetadata =
    meta !== null &&
    [
      versionKey,
      "io.modelcontextprotocol/clientInfo",
      "io.modelcontextprotocol/clientCapabilities",
    ].some((key) => Object.hasOwn(meta, key));
  const headerVersion = input.headers.get("mcp-protocol-version");
  const isProbe = method === "server/discover";
  // A legacy initialize explicitly negotiates its own version. Some existing clients
  // try a newer version in that handshake; preserve their supported-version response.
  if (
    !isProbe &&
    !hasModernMetadata &&
    (method === "initialize" || headerVersion === null || knownToLegacySdk.has(headerVersion))
  )
    return null;

  if (!input.originAllowed || !input.authorized) return error(null, 403, -32001, "Access denied");
  const id =
    typeof rpc.id === "string" || (typeof rpc.id === "number" && Number.isSafeInteger(rpc.id))
      ? rpc.id
      : null;
  if (id === null || rpc.jsonrpc !== "2.0" || typeof method !== "string")
    return error(null, 400, -32600, "Invalid request");
  const requested = meta?.[versionKey];
  if (
    typeof requested !== "string" ||
    requested !== headerVersion ||
    method !== input.headers.get("mcp-method")
  )
    return error(id, 400, -32020, "Header mismatch");
  if (!dateVersion.test(requested)) return error(id, 400, -32602, "Invalid version identifier");
  if (knownToLegacySdk.has(requested))
    return error(id, 400, -32600, "Use the legacy initialize handshake for this revision");
  const profile = input.readOnlyIdentity;
  if (profile && (!isId(profile.orgId, "org") || !isId(profile.employeeId, "emp")))
    return error(null, 403, -32001, "Access denied");
  if (requested === MODERN_MCP_REVISION && profile && params && meta)
    return statusProfile(id, method, params, meta, input.headers, profile);
  // Never echo arguments, instructions, arbitrary strings or credentials.
  return error(id, 400, -32022, "Unsupported protocol version", {
    requested,
    supported: profile ? [MODERN_MCP_REVISION, ...legacyVersions] : legacyVersions,
  });
}

const toolName = "kumiro_identity";
const identityTool = {
  name: toolName,
  description: "Read the opaque organization and employee IDs of your own authenticated session.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: {
    type: "object",
    properties: {
      org_id: { type: "string" },
      employee_id: { type: "string" },
    },
    required: ["org_id", "employee_id"],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
    idempotentHint: true,
  },
};
function statusProfile(
  id: string | number,
  method: string,
  params: Record<string, unknown>,
  meta: Record<string, unknown>,
  headers: Pick<Headers, "get">,
  profile: { orgId: string; employeeId: string },
): Response {
  const invalid = () => error(id, 400, -32602, "Invalid request parameters");
  const ok = (result: Record<string, unknown>) =>
    Response.json(
      {
        jsonrpc: "2.0",
        id,
        result: { resultType: "complete", ...result },
      },
      { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
    );
  const info = meta["io.modelcontextprotocol/clientInfo"];
  const text = (v: unknown) => typeof v === "string" && v.trim().length > 0 && v.length <= 256;
  if (
    !obj(info) ||
    !text(info.name) ||
    !text(info.version) ||
    !obj(meta["io.modelcontextprotocol/clientCapabilities"])
  )
    return invalid();
  if (headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json")
    return error(id, 415, -32600, "JSON content type required");
  const media = (headers.get("accept") ?? "")
    .toLowerCase()
    .split(",")
    .flatMap((item) => {
      const [type, ...parameters] = item
        .trim()
        .split(";")
        .map((x) => x.trim());
      const q = parameters.find((x) => x.startsWith("q="));
      return type && (!q || (Number(q.slice(2)) > 0 && Number(q.slice(2)) <= 1)) ? [type] : [];
    });
  if (!media.includes("application/json") || !media.includes("text/event-stream"))
    return error(id, 406, -32600, "JSON and event-stream acceptance required");

  const nameHeader = headers.get("mcp-name");
  if (method === "tools/call" && (typeof params.name !== "string" || nameHeader !== params.name))
    return error(id, 400, -32020, "Tool name header mismatch");
  if (
    method !== "tools/call" &&
    (method === "server/discover" || method === "tools/list") &&
    nameHeader !== null
  )
    return error(id, 400, -32020, "Unexpected tool name header");
  const paramsOnly = (...keys: string[]) =>
    Object.keys(params).every((k) => k === "_meta" || keys.includes(k));
  if (method === "server/discover") {
    if (!paramsOnly()) return invalid();
    return ok({
      supportedVersions: [MODERN_MCP_REVISION, ...legacyVersions],
      capabilities: { tools: {} },
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "kumiro-readonly", version: "0.1.0" },
      },
      instructions:
        "The experimental 2026 profile exposes only your authenticated identity. The separate legacy revisions use initialize.",
    });
  }
  if (method === "tools/list") {
    if (!paramsOnly()) return invalid(); // Entire catalog in one page; no valid continuation cursor.
    return ok({ tools: [identityTool] });
  }
  if (method === "tools/call") {
    if (params.name !== toolName) return error(id, 400, -32602, "Unknown tool");
    if (!paramsOnly("name", "arguments")) return invalid();
    const args = params.arguments;
    if (args !== undefined && (!obj(args) || Object.keys(args).length)) return invalid();
    const own = { org_id: profile.orgId, employee_id: profile.employeeId };
    return ok({
      structuredContent: own,
      content: [{ type: "text", text: JSON.stringify(own) }],
      isError: false,
    });
  }
  return error(id, 404, -32601, "Method not found");
}
