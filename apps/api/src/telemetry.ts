import { redactSecrets, sha256Hex } from "@ai-company/domain";

const CORRELATION_ID = /^[A-Za-z][A-Za-z0-9_.:-]{7,127}$/;
const TENANT_PATH = /^\/orgs\/(org_[0-9a-f]{32})(?:\/|$)/;

export function correlationIdFrom(header: string | undefined, requestId: string): string {
  return header && CORRELATION_ID.test(header) ? header : requestId;
}

export function tenantIdFromPath(path: string): string | undefined {
  return TENANT_PATH.exec(path)?.[1];
}

export function sanitizeTelemetryPath(path: string): string {
  const normalized = path
    .replace(/\/orgs\/org_[0-9a-f]{32}/g, "/orgs/:orgId")
    .replace(/^\/j\/[^/]+/g, "/j/:token")
    .replace(/\/uploads\/[^/]+/g, "/uploads/:token")
    .replace(/\/downloads\/[^/]+/g, "/downloads/:token");
  return redactSecrets(normalized);
}

type RequestTelemetry = {
  requestId: string;
  correlationId: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
};

/** Emits a low-cardinality request record with no query string, headers, body, or credentials. */
export async function recordHttpRequest(env: unknown, request: RequestTelemetry): Promise<void> {
  if ((env as { OBSERVABILITY_LOGS?: string }).OBSERVABILITY_LOGS !== "enabled") return;
  const tenantId = tenantIdFromPath(request.path);
  const tenantHash = tenantId ? (await sha256Hex(tenantId)).slice(0, 24) : undefined;
  console.log(
    JSON.stringify({
      event: "http.request",
      request_id: request.requestId,
      correlation_id: request.correlationId,
      tenant_hash: tenantHash,
      method: request.method,
      path: sanitizeTelemetryPath(request.path),
      status: request.status,
      duration_ms: request.durationMs,
    }),
  );
}
