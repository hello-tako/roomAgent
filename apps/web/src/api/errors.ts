/**
 * Zero-React event bus for global HTTP 402 upgrade prompts and HTTP 403 `ORG_ABUSE_LOCKED`
 * notices, plus the unified `isFeatureDisabledError` helper.
 *
 * Intentionally avoids importing from `./kumiro` so `requestJson` can call
 * `inspectApiErrorResponse(response.status, parsed)` without introducing a circular dependency.
 */

export type UpgradeErrorCode =
  "PLAN_LIMIT_REACHED" | "FEATURE_NOT_IN_PLAN" | "UPGRADE_REQUIRED" | "PLAN_UPGRADE_REQUIRED";

export interface UpgradePromptDetail {
  code: UpgradeErrorCode;
  message: string;
  resource: string;
  current: number | null;
  limit: number | null;
  current_plan: string;
  recommended_plan: string;
  upgrade_url: string;
  reset_at?: string | null;
  request_id?: string | null;
}

export interface OrgLockedDetail {
  code: "ORG_ABUSE_LOCKED";
  message: string;
  reason?: string | null;
  request_id?: string | null;
}

const UPGRADE_ERROR_CODES = new Set<string>([
  "PLAN_LIMIT_REACHED",
  "FEATURE_NOT_IN_PLAN",
  "UPGRADE_REQUIRED",
  "PLAN_UPGRADE_REQUIRED",
]);

const DEFAULT_UPGRADE_URL = "/app/billing";

const upgradeListeners = new Set<(detail: UpgradePromptDetail) => void>();
const orgLockedListeners = new Set<(detail: OrgLockedDetail) => void>();

export function emitUpgradeRequired(detail: UpgradePromptDetail): void {
  for (const listener of upgradeListeners) {
    listener(detail);
  }
}

export function subscribeUpgradeRequired(fn: (detail: UpgradePromptDetail) => void): () => void {
  upgradeListeners.add(fn);
  return () => {
    upgradeListeners.delete(fn);
  };
}

export function emitOrgLocked(detail: OrgLockedDetail): void {
  for (const listener of orgLockedListeners) {
    listener(detail);
  }
}

export function subscribeOrgLocked(fn: (detail: OrgLockedDetail) => void): () => void {
  orgLockedListeners.add(fn);
  return () => {
    orgLockedListeners.delete(fn);
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function sanitizeUpgradeUrl(raw: string | undefined): string {
  if (
    !raw ||
    !raw.startsWith("/") ||
    raw.startsWith("//") ||
    raw.includes("\\") ||
    hasControlChar(raw)
  ) {
    return DEFAULT_UPGRADE_URL;
  }
  return raw;
}

function defaultRecommendedPlan(currentPlan: string, resource: string): string {
  if (resource === "seats" || resource === "audit_log" || resource === "roles") {
    return "team_yearly";
  }
  return currentPlan.toLowerCase().startsWith("free") ? "pro_yearly" : "team_yearly";
}

/**
 * Inspects a failed API response body and emits the corresponding global event for:
 * - `402` (`PLAN_LIMIT_REACHED`, `FEATURE_NOT_IN_PLAN`, `UPGRADE_REQUIRED`, `PLAN_UPGRADE_REQUIRED`)
 * - `403` (`ORG_ABUSE_LOCKED`)
 *
 * Returns `true` when an event was emitted, `false` otherwise.
 */
export function inspectApiErrorResponse(status: number, body: unknown): boolean {
  const root = asRecord(body);
  const errObj = asRecord(root?.error);
  const details = asRecord(errObj?.details);

  const code = asString(errObj?.code) ?? asString(root?.code) ?? "";
  const requestId = asString(errObj?.request_id) ?? asString(root?.request_id) ?? null;

  if (status === 402 && UPGRADE_ERROR_CODES.has(code)) {
    const resource =
      asString(details?.resource) ??
      asString(errObj?.resource) ??
      asString(root?.resource) ??
      "plan";
    const currentPlan =
      asString(details?.current_plan) ??
      asString(root?.current_plan) ??
      asString(errObj?.plan_code) ??
      "free";
    const recommendedPlan =
      asString(details?.recommended_plan) ??
      asString(root?.recommended_plan) ??
      defaultRecommendedPlan(currentPlan, resource);
    const upgradeUrl = sanitizeUpgradeUrl(
      asString(details?.upgrade_url) ?? asString(root?.upgrade_url),
    );
    const current =
      asNullableNumber(details?.current) ??
      asNullableNumber(errObj?.used) ??
      asNullableNumber(root?.current_usage) ??
      asNullableNumber(root?.used);
    const limit =
      asNullableNumber(details?.limit) ??
      asNullableNumber(errObj?.limit) ??
      asNullableNumber(root?.limit);
    const resetAt =
      asString(details?.reset_at) ?? asString(errObj?.reset_at) ?? asString(root?.reset_at) ?? null;
    const message =
      asString(errObj?.message) ??
      asString(root?.message) ??
      "Your current workspace plan has reached its limit. Upgrade to continue.";

    emitUpgradeRequired({
      code: code as UpgradeErrorCode,
      message,
      resource,
      current,
      limit,
      current_plan: currentPlan,
      recommended_plan: recommendedPlan,
      upgrade_url: upgradeUrl,
      reset_at: resetAt,
      request_id: requestId,
    });
    return true;
  }

  if (status === 403 && code === "ORG_ABUSE_LOCKED") {
    const message =
      asString(errObj?.message) ??
      asString(root?.message) ??
      "This workspace has been temporarily locked. Please contact support for assistance.";
    const reason = asString(details?.reason) ?? asString(root?.reason) ?? null;
    emitOrgLocked({
      code: "ORG_ABUSE_LOCKED",
      message,
      reason,
      request_id: requestId,
    });
    return true;
  }

  return false;
}

/** Convenience helper for thrown `ApiError`-shaped values without importing `ApiError`. */
export function inspectApiError(error: unknown): boolean {
  const rec = asRecord(error);
  if (!rec || typeof rec.status !== "number") return false;
  return inspectApiErrorResponse(rec.status, {
    error: {
      code: rec.code,
      message: rec.message,
      details: rec.details,
    },
  });
}

/** Returns `true` only when a thrown error represents an HTTP `404 FEATURE_DISABLED` response. */
export function isFeatureDisabledError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { status?: unknown; code?: unknown };
  return candidate.status === 404 && candidate.code === "FEATURE_DISABLED";
}
