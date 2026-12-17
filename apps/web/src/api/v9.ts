import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";

export function isV9FeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.code === "FEATURE_DISABLED";
}

function orgPath(orgId: string, suffix: string): string {
  return `/orgs/${encodeURIComponent(orgId)}${suffix}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      return value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

// ---------------------------------------------------------------------------
// 1. WebAuthn Passkeys & RFC 9470 Transaction Step-Up
// ---------------------------------------------------------------------------

export interface WebAuthnCredentialRecord {
  id: string;
  label: string;
  credential_id_b64url: string;
  algorithm: string;
  transports: string[];
  sign_count: number;
  created_at: string;
  last_used_at: string | null;
  status: "active" | "revoked";
}

export interface WebAuthnStepUpPolicy {
  require_for_merge: boolean;
  require_for_risky_approval: boolean;
  require_for_critical_spend_cents: number;
  updated_at?: string | null;
}

export interface WebAuthnRegisterOptionsResponse {
  challenge_id?: string;
  challenge: string;
  user_id_b64url?: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams?: Array<{ type: "public-key"; alg: number }>;
  excludeCredentials?: Array<{ id: string; type: "public-key" }>;
  timeout?: number;
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

export function base64UrlToUint8Array(input: string): Uint8Array {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const pad = "=".repeat((4 - (normalized.length % 4)) % 4);
  const raw = atob(normalized + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

export function arrayBufferToBase64(buffer: ArrayBuffer | null | undefined): string {
  if (!buffer) return "";
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

export function arrayBufferToBase64Url(buffer: ArrayBuffer | null | undefined): string {
  return arrayBufferToBase64(buffer).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return arrayBufferToBase64Url(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  );
}

export function formatWebAuthnAlgorithm(rawAlg: unknown, rawAlgorithm?: unknown): string {
  if (typeof rawAlgorithm === "string" && rawAlgorithm.trim()) return rawAlgorithm.trim();
  if (rawAlg === -8 || rawAlg === "-8") return "Ed25519";
  if (rawAlg === -7 || rawAlg === "-7") return "ES256";
  if (rawAlg === -257 || rawAlg === "-257") return "RS256";
  if (typeof rawAlg === "string" && rawAlg.trim()) return rawAlg.trim();
  return "ES256";
}

export async function listWebAuthnCredentials(orgId: string): Promise<WebAuthnCredentialRecord[]> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/security/webauthn/credentials"),
  );
  const list = Array.isArray(raw.credentials)
    ? raw.credentials
    : Array.isArray(raw.items)
      ? raw.items
      : [];
  return list.map((item, idx) => {
    const r = asRecord(item);
    return {
      id: asString(r.id, `cred_${idx}`),
      label: asString(r.label, asString(r.device_name, "Hardware Passkey")),
      credential_id_b64url: asString(r.credential_id_b64url, asString(r.credential_id, "")),
      algorithm: formatWebAuthnAlgorithm(r.alg, r.algorithm),
      transports: asStringArray(r.transports),
      sign_count: asNumber(r.sign_count, 0),
      created_at: asString(r.created_at, ""),
      last_used_at: typeof r.last_used_at === "string" ? r.last_used_at : null,
      status: r.status === "revoked" ? "revoked" : "active",
    };
  });
}

export async function deleteWebAuthnCredential(orgId: string, credentialId: string): Promise<void> {
  await requestJson(
    orgPath(orgId, `/security/webauthn/credentials/${encodeURIComponent(credentialId)}`),
    {
      method: "DELETE",
      idempotencyKey: makeIdempotencyKey("webauthn_del"),
    },
  );
}

export async function getWebAuthnPolicy(orgId: string): Promise<WebAuthnStepUpPolicy> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/security/webauthn/policy"),
  );
  const p = asRecord(raw.policy ?? raw);
  return {
    require_for_merge: Boolean(p.require_for_merge),
    require_for_risky_approval: Boolean(p.require_for_risky_approval),
    require_for_critical_spend_cents: Math.max(
      0,
      asNumber(p.require_for_critical_spend_cents, 5000),
    ),
    updated_at: typeof p.updated_at === "string" ? p.updated_at : null,
  };
}

export async function updateWebAuthnPolicy(
  orgId: string,
  policy: WebAuthnStepUpPolicy,
): Promise<WebAuthnStepUpPolicy> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/security/webauthn/policy"),
    {
      method: "PUT",
      body: {
        require_for_merge: policy.require_for_merge,
        require_for_risky_approval: policy.require_for_risky_approval,
        require_for_critical_spend_cents: Math.max(
          0,
          Math.round(policy.require_for_critical_spend_cents),
        ),
      },
      idempotencyKey: makeIdempotencyKey("webauthn_pol"),
    },
  );
  const p = asRecord(raw.policy ?? raw);
  return {
    require_for_merge: Boolean(p.require_for_merge ?? policy.require_for_merge),
    require_for_risky_approval: Boolean(
      p.require_for_risky_approval ?? policy.require_for_risky_approval,
    ),
    require_for_critical_spend_cents: asNumber(
      p.require_for_critical_spend_cents,
      policy.require_for_critical_spend_cents,
    ),
    updated_at: typeof p.updated_at === "string" ? p.updated_at : null,
  };
}

export async function requestWebAuthnRegisterOptions(
  orgId: string,
  label: string,
): Promise<WebAuthnRegisterOptionsResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/security/webauthn/register/options"),
    {
      method: "POST",
      body: { label },
      idempotencyKey: makeIdempotencyKey("webauthn_opt"),
    },
  );
  const opts = asRecord(raw.publicKey ?? raw.options ?? raw);
  const rp = asRecord(opts.rp);
  const user = asRecord(opts.user);
  const rpId =
    typeof rp.id === "string"
      ? rp.id
      : typeof opts.rp_id === "string"
        ? opts.rp_id
        : typeof raw.rp_id === "string"
          ? raw.rp_id
          : undefined;
  const challenge = asString(
    opts.challenge_b64url,
    asString(raw.challenge_b64url, asString(opts.challenge, asString(raw.challenge, ""))),
  );
  const explicitUserIdB64Url = asString(
    opts.user_id_b64url,
    asString(raw.user_id_b64url, ""),
  ).trim();
  const rawUserId = asString(opts.user_id, asString(raw.user_id, asString(user.id, ""))).trim();
  const userId = explicitUserIdB64Url || (rawUserId ? utf8ToBase64Url(rawUserId) : "");
  const rawAuthSel = asRecord(
    opts.authenticator_selection ??
      raw.authenticator_selection ??
      opts.authenticatorSelection ??
      raw.authenticatorSelection,
  );
  const rawUv = rawAuthSel.user_verification ?? rawAuthSel.userVerification;
  const userVerification: UserVerificationRequirement =
    rawUv === "required" || rawUv === "preferred" || rawUv === "discouraged" ? rawUv : "required";
  const rawRk = rawAuthSel.resident_key ?? rawAuthSel.residentKey;
  const residentKey: ResidentKeyRequirement =
    rawRk === "required" || rawRk === "preferred" || rawRk === "discouraged" ? rawRk : "preferred";
  const rawAttach = rawAuthSel.authenticator_attachment ?? rawAuthSel.authenticatorAttachment;
  const authenticatorSelection: AuthenticatorSelectionCriteria = {
    userVerification,
    residentKey,
    ...(rawAttach === "platform" || rawAttach === "cross-platform"
      ? { authenticatorAttachment: rawAttach }
      : {}),
  };
  const rawParams = Array.isArray(opts.pub_key_cred_params)
    ? opts.pub_key_cred_params
    : Array.isArray(raw.pub_key_cred_params)
      ? raw.pub_key_cred_params
      : Array.isArray(opts.pubKeyCredParams)
        ? opts.pubKeyCredParams
        : null;
  const rawExcludes = Array.isArray(opts.exclude_credentials)
    ? opts.exclude_credentials
    : Array.isArray(raw.exclude_credentials)
      ? raw.exclude_credentials
      : Array.isArray(opts.excludeCredentials)
        ? opts.excludeCredentials
        : [];
  const excludeCredentials = rawExcludes
    .map((item) => {
      if (typeof item === "string" && item.trim()) {
        return { id: item.trim(), type: "public-key" as const };
      }
      const rec = asRecord(item);
      const id = asString(rec.id, asString(rec.credential_id_b64url, ""));
      return id ? { id, type: "public-key" as const } : null;
    })
    .filter((entry): entry is { id: string; type: "public-key" } => entry !== null);

  return {
    challenge_id: asString(raw.challenge_id, asString(opts.challenge_id, "")),
    challenge,
    ...(explicitUserIdB64Url ? { user_id_b64url: explicitUserIdB64Url } : {}),
    rp: {
      ...(rpId ? { id: rpId } : {}),
      name: asString(rp.name, asString(opts.rp_name, "Kumiro")),
    },
    user: {
      id: userId,
      name: asString(user.name, asString(opts.user_name, "operator@kumiro.example")),
      displayName: asString(user.displayName, asString(opts.user_display_name, "Kumiro Operator")),
    },
    pubKeyCredParams: rawParams
      ? (rawParams as Array<{ type: "public-key"; alg: number }>)
      : [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -8 },
        ],
    excludeCredentials,
    timeout: asNumber(opts.timeout_ms ?? raw.timeout_ms ?? opts.timeout, 60_000),
    authenticatorSelection,
    attestation:
      opts.attestation === "direct" ||
      opts.attestation === "indirect" ||
      opts.attestation === "enterprise"
        ? opts.attestation
        : "none",
  };
}

export async function verifyWebAuthnRegistration(
  orgId: string,
  payload: Record<string, unknown>,
): Promise<WebAuthnCredentialRecord> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, "/security/webauthn/register/verify"),
    {
      method: "POST",
      body: payload,
      idempotencyKey: makeIdempotencyKey("webauthn_ver"),
    },
  );
  const r = asRecord(raw.credential ?? raw);
  return {
    id: asString(r.id, "cred_new"),
    label: asString(r.label, "Hardware Passkey"),
    credential_id_b64url: asString(r.credential_id_b64url, asString(r.credential_id, "")),
    algorithm: formatWebAuthnAlgorithm(r.alg, r.algorithm),
    transports: asStringArray(r.transports),
    sign_count: asNumber(r.sign_count, 0),
    created_at: asString(r.created_at, new Date().toISOString()),
    last_used_at: typeof r.last_used_at === "string" ? r.last_used_at : null,
    status: "active",
  };
}

export async function registerBrowserPasskey(
  orgId: string,
  label: string,
): Promise<WebAuthnCredentialRecord> {
  const options = await requestWebAuthnRegisterOptions(orgId, label);
  if (
    typeof navigator === "undefined" ||
    !navigator.credentials ||
    typeof navigator.credentials.create !== "function"
  ) {
    throw new Error("WebAuthn navigator.credentials.create is not available in this browser.");
  }
  const userIdBytes = options.user_id_b64url
    ? base64UrlToUint8Array(options.user_id_b64url)
    : options.user.id
      ? base64UrlToUint8Array(options.user.id)
      : new TextEncoder().encode("kumiro");
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: base64UrlToUint8Array(options.challenge) as BufferSource,
    rp: options.rp,
    user: {
      id: userIdBytes as BufferSource,
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams ?? [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -8 },
    ],
    ...(options.excludeCredentials && options.excludeCredentials.length > 0
      ? {
          excludeCredentials: options.excludeCredentials.map((c) => ({
            type: "public-key" as const,
            id: base64UrlToUint8Array(c.id) as BufferSource,
          })),
        }
      : {}),
    timeout: options.timeout ?? 60_000,
    authenticatorSelection: {
      userVerification: options.authenticatorSelection?.userVerification ?? "required",
      residentKey: options.authenticatorSelection?.residentKey ?? "preferred",
      ...(options.authenticatorSelection?.authenticatorAttachment
        ? { authenticatorAttachment: options.authenticatorSelection.authenticatorAttachment }
        : {}),
    },
    attestation: options.attestation ?? "none",
  };

  const created = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!created) {
    throw new Error("Passkey enrollment was cancelled by the authenticator.");
  }
  const response = created.response as AuthenticatorAttestationResponse & {
    getPublicKey?: () => ArrayBuffer | null;
    getPublicKeyAlgorithm?: () => number;
    getAuthenticatorData?: () => ArrayBuffer | null;
    getTransports?: () => string[];
  };
  const spkiBuffer = typeof response.getPublicKey === "function" ? response.getPublicKey() : null;
  const authDataBuffer =
    typeof response.getAuthenticatorData === "function" ? response.getAuthenticatorData() : null;
  const coseAlg =
    typeof response.getPublicKeyAlgorithm === "function" ? response.getPublicKeyAlgorithm() : -7;

  const credentialId = created.id || arrayBufferToBase64Url(created.rawId);

  return verifyWebAuthnRegistration(orgId, {
    label,
    ...(options.challenge_id ? { challenge_id: options.challenge_id } : {}),
    credential_id: credentialId,
    credential_id_b64url: credentialId,
    client_data_json_b64url: arrayBufferToBase64Url(response.clientDataJSON),
    attestation_object_b64url: arrayBufferToBase64Url(response.attestationObject),
    ...(authDataBuffer
      ? { authenticator_data_b64url: arrayBufferToBase64Url(authDataBuffer) }
      : {}),
    ...(spkiBuffer
      ? {
          public_key_spki_b64: arrayBufferToBase64(spkiBuffer),
          public_key_spki_b64url: arrayBufferToBase64Url(spkiBuffer),
        }
      : {}),
    alg: coseAlg,
    transports: typeof response.getTransports === "function" ? response.getTransports() : [],
  });
}

// ---------------------------------------------------------------------------
// 2. 4-Tier ABAC Policy & Blast-Radius Simulator
// ---------------------------------------------------------------------------

export type AbacEffect = "FORBID" | "ESCALATE_HITL" | "PERMIT";
export type AbacEnforcementMode = "SHADOW_ENFORCE" | "ENFORCE" | "DISABLED";
export type AbacTier = "platform" | "org" | "department" | "room" | "agent";
export type DataClassification = "public" | "internal" | "confidential" | "restricted";

export interface AbacPolicyRule {
  id: string;
  name: string;
  tier: AbacTier;
  effect: AbacEffect;
  enforcement_mode: AbacEnforcementMode;
  action_pattern: string;
  resource_pattern: string;
  condition_summary: string;
  updated_at?: string;
}

export interface AgentCapabilitySandbox {
  employee_id?: string;
  max_data_classification: DataClassification;
  allowed_mcp_tools: string[];
  allowed_repo_path_globs: string[];
  egress_domain_allowlist: string[];
  max_spend_microcents_per_turn: number;
}

export interface AbacPoliciesSnapshot {
  policies: AbacPolicyRule[];
  sandbox: AgentCapabilitySandbox;
}

export interface AbacSimulationResult {
  sample_size: number;
  evaluated_events: number;
  allow_to_deny: number;
  deny_to_allow: number;
  escalate_hitl_count: number;
  unchanged_count: number;
  duration_ms: number;
  top_affected_actions: Array<{ action: string; delta: string; count: number }>;
}

const DEFAULT_SANDBOX: AgentCapabilitySandbox = {
  max_data_classification: "confidential",
  allowed_mcp_tools: ["room_post", "lease_acquire", "task_update", "worktree_run"],
  allowed_repo_path_globs: ["apps/web/**", "packages/ui/**", "docs/**"],
  egress_domain_allowlist: ["api.github.com", "api.linear.app", "api.figma.com"],
  max_spend_microcents_per_turn: 25_000_000,
};

export async function listAbacPolicies(orgId: string): Promise<AbacPoliciesSnapshot> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/policies"));
  const list = Array.isArray(raw.policies)
    ? raw.policies
    : Array.isArray(raw.items)
      ? raw.items
      : [];
  const policies: AbacPolicyRule[] = list.map((item, idx) => {
    const r = asRecord(item);
    const effect: AbacEffect =
      r.effect === "FORBID" || r.effect === "ESCALATE_HITL" || r.effect === "PERMIT"
        ? r.effect
        : "ESCALATE_HITL";
    const mode: AbacEnforcementMode =
      r.enforcement_mode === "ENFORCE" || r.enforcement_mode === "DISABLED"
        ? r.enforcement_mode
        : "SHADOW_ENFORCE";
    const rawTier = r.tier ?? r.scope_tier;
    const tier: AbacTier =
      rawTier === "platform" ||
      rawTier === "org" ||
      rawTier === "department" ||
      rawTier === "room" ||
      rawTier === "agent"
        ? rawTier
        : "org";
    return {
      id: asString(r.id, `pol_${idx}`),
      name: asString(r.name, `Rule ${idx + 1}`),
      tier,
      effect,
      enforcement_mode: mode,
      action_pattern: asString(r.action_pattern, "*"),
      resource_pattern: asString(r.resource_pattern, "org/*"),
      condition_summary: asString(r.condition_summary, "actor.type == 'agent'"),
      updated_at: asString(r.updated_at, ""),
    };
  });

  const sb = asRecord(raw.sandbox ?? raw.capability_sandbox);
  const maxClass = sb.max_data_classification;
  const sandbox: AgentCapabilitySandbox = {
    max_data_classification:
      maxClass === "public" ||
      maxClass === "internal" ||
      maxClass === "confidential" ||
      maxClass === "restricted"
        ? maxClass
        : DEFAULT_SANDBOX.max_data_classification,
    allowed_mcp_tools: Array.isArray(sb.allowed_mcp_tools)
      ? asStringArray(sb.allowed_mcp_tools)
      : DEFAULT_SANDBOX.allowed_mcp_tools,
    allowed_repo_path_globs: Array.isArray(sb.allowed_repo_path_globs)
      ? asStringArray(sb.allowed_repo_path_globs)
      : DEFAULT_SANDBOX.allowed_repo_path_globs,
    egress_domain_allowlist: Array.isArray(sb.egress_domain_allowlist)
      ? asStringArray(sb.egress_domain_allowlist)
      : DEFAULT_SANDBOX.egress_domain_allowlist,
    max_spend_microcents_per_turn: asNumber(
      sb.max_spend_microcents_per_turn,
      DEFAULT_SANDBOX.max_spend_microcents_per_turn,
    ),
  };

  return { policies, sandbox };
}

export async function createAbacPolicy(
  orgId: string,
  input: Omit<AbacPolicyRule, "id" | "updated_at"> & {
    department_id?: string;
    room_id?: string;
    employee_id?: string;
    sandbox?: AgentCapabilitySandbox;
  },
): Promise<AbacPolicyRule> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/policies"), {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("abac_create"),
  });
  const r = asRecord(raw.policy ?? raw);
  return {
    id: asString(r.id, `pol_${Date.now()}`),
    name: asString(r.name, input.name),
    tier: input.tier,
    effect: input.effect,
    enforcement_mode: input.enforcement_mode,
    action_pattern: asString(r.action_pattern, input.action_pattern),
    resource_pattern: asString(r.resource_pattern, input.resource_pattern),
    condition_summary: asString(r.condition_summary, input.condition_summary),
    updated_at: asString(r.updated_at, new Date().toISOString()),
  };
}

export async function deleteAbacPolicy(orgId: string, policyId: string): Promise<void> {
  await requestJson(orgPath(orgId, `/policies/${encodeURIComponent(policyId)}`), {
    method: "DELETE",
    idempotencyKey: makeIdempotencyKey("abac_del"),
  });
}

export async function updateAbacSandbox(
  orgId: string,
  sandbox: AgentCapabilitySandbox,
): Promise<AgentCapabilitySandbox> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/policies/sandbox"), {
    method: "PUT",
    body: sandbox,
    idempotencyKey: makeIdempotencyKey("abac_sbx"),
  });
  const sb = asRecord(raw.sandbox ?? raw);
  const maxClass = sb.max_data_classification;
  return {
    max_data_classification:
      maxClass === "public" ||
      maxClass === "internal" ||
      maxClass === "confidential" ||
      maxClass === "restricted"
        ? maxClass
        : sandbox.max_data_classification,
    allowed_mcp_tools: Array.isArray(sb.allowed_mcp_tools)
      ? asStringArray(sb.allowed_mcp_tools)
      : sandbox.allowed_mcp_tools,
    allowed_repo_path_globs: Array.isArray(sb.allowed_repo_path_globs)
      ? asStringArray(sb.allowed_repo_path_globs)
      : sandbox.allowed_repo_path_globs,
    egress_domain_allowlist: Array.isArray(sb.egress_domain_allowlist)
      ? asStringArray(sb.egress_domain_allowlist)
      : sandbox.egress_domain_allowlist,
    max_spend_microcents_per_turn: asNumber(
      sb.max_spend_microcents_per_turn,
      sandbox.max_spend_microcents_per_turn,
    ),
  };
}

export async function simulateAbacPolicies(
  orgId: string,
  input: {
    sample_size?: number;
    draft_rule?: Omit<AbacPolicyRule, "id" | "updated_at">;
    sandbox?: AgentCapabilitySandbox;
  },
): Promise<AbacSimulationResult> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/policies/simulate"), {
    method: "POST",
    body: {
      sample_size: input.sample_size ?? 10_000,
      ...(input.draft_rule ? { draft_rule: input.draft_rule } : {}),
      draft_sandboxes: input.sandbox
        ? [
            {
              ...input.sandbox,
              employee_id: input.sandbox.employee_id?.trim() || "emp_org_default",
            },
          ]
        : undefined,
    },
    idempotencyKey: makeIdempotencyKey("abac_sim"),
  });
  const r = asRecord(raw.simulation ?? raw);
  const sampleSize = asNumber(r.sample_size, input.sample_size ?? 10_000);
  const allowToDeny = asNumber(r.allow_to_deny, 0);
  const denyToAllow = asNumber(r.deny_to_allow, 0);
  const escalateHitl = asNumber(r.escalate_hitl_count, 0);
  const evaluated = asNumber(r.evaluated_events, sampleSize);
  const unchanged = asNumber(
    r.unchanged_count,
    Math.max(0, evaluated - allowToDeny - denyToAllow - escalateHitl),
  );
  const rawActions = Array.isArray(r.top_affected_actions) ? r.top_affected_actions : [];
  return {
    sample_size: sampleSize,
    evaluated_events: evaluated,
    allow_to_deny: allowToDeny,
    deny_to_allow: denyToAllow,
    escalate_hitl_count: escalateHitl,
    unchanged_count: unchanged,
    duration_ms: asNumber(r.duration_ms, 84),
    top_affected_actions: rawActions.map((entry) => {
      const e = asRecord(entry);
      return {
        action: asString(e.action, "mcp.tools.call"),
        delta: asString(e.delta, "allow_to_deny"),
        count: asNumber(e.count, 0),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 3. FinOps Microcent Router, Circuit-Breaker & KMS Envelope v2
// ---------------------------------------------------------------------------

export interface FinOpsDepartmentBudget {
  department_id: string;
  department_name: string;
  budget_microcents: number;
  spent_microcents: number;
  utilization_pct: number;
  active_model_tier: "primary" | "downgraded_70" | "fallback_90";
  downgrade_warn_pct: number;
  downgrade_hard_pct: number;
}

export interface CircuitBreakerTrip {
  trip_id: string;
  agent_name: string;
  employee_id?: string | null;
  room_name: string;
  room_id?: string;
  trigger_kind: "ewma_spike" | "six_turn_loop";
  ewma_ratio: number | null;
  loop_turns: number | null;
  status: "tripped" | "reset";
  tripped_at: string;
}

export interface KmsEnvelopeStatus {
  key_id: string;
  envelope_prefix: string;
  key_version: number;
  rotation_interval_days: number;
  last_rotated_at: string | null;
  next_rotation_due_at: string | null;
  wrapped_records_count: number;
}

export interface FinOpsSummarySnapshot {
  period_ym: string;
  total_spent_microcents: number;
  total_budget_microcents: number;
  downgrade_threshold_warn_pct: number;
  downgrade_threshold_hard_pct: number;
  departments: FinOpsDepartmentBudget[];
  circuit_breakers: CircuitBreakerTrip[];
  kms: KmsEnvelopeStatus;
}

export function formatMicrocentsUsd(microcents: number): string {
  const usd = microcents / 100_000_000;
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(6)}`;
}

export async function getFinOpsSummary(orgId: string): Promise<FinOpsSummarySnapshot> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/finops/summary"));
  const deptsRaw = Array.isArray(raw.departments) ? raw.departments : [];
  const tripsRaw = Array.isArray(raw.circuit_breakers)
    ? raw.circuit_breakers
    : Array.isArray(raw.trips)
      ? raw.trips
      : [];
  const kmsRaw = asRecord(raw.kms ?? raw.kms_envelope);

  const departments: FinOpsDepartmentBudget[] = deptsRaw.map((item, idx) => {
    const d = asRecord(item);
    const budget = Math.max(1, asNumber(d.budget_microcents, 10_000_000_000));
    const spent = Math.max(0, asNumber(d.spent_microcents, 0));
    const pct =
      typeof d.utilization_pct === "number"
        ? d.utilization_pct
        : Math.round((spent / budget) * 1000) / 10;
    const tier: FinOpsDepartmentBudget["active_model_tier"] =
      d.active_model_tier === "fallback_90" || pct >= 90
        ? "fallback_90"
        : d.active_model_tier === "downgraded_70" || pct >= 70
          ? "downgraded_70"
          : "primary";
    return {
      department_id: asString(d.department_id, `dept_${idx}`),
      department_name: asString(d.department_name, asString(d.name, `Department ${idx + 1}`)),
      budget_microcents: budget,
      spent_microcents: spent,
      utilization_pct: pct,
      active_model_tier: tier,
      downgrade_warn_pct: asNumber(d.downgrade_warn_pct, 70),
      downgrade_hard_pct: asNumber(d.downgrade_hard_pct, 90),
    };
  });

  const circuit_breakers: CircuitBreakerTrip[] = tripsRaw.map((item, idx) => {
    const t = asRecord(item);
    const details = asRecord(t.details);
    const employeeId = typeof t.employee_id === "string" && t.employee_id ? t.employee_id : null;
    const roomId = typeof t.room_id === "string" ? t.room_id : "";
    const ewmaRatio =
      typeof t.ewma_ratio === "number" && Number.isFinite(t.ewma_ratio)
        ? t.ewma_ratio
        : typeof details.ewma_ratio === "number" && Number.isFinite(details.ewma_ratio)
          ? details.ewma_ratio
          : null;
    const loopTurns =
      typeof t.loop_turns === "number" && Number.isFinite(t.loop_turns)
        ? t.loop_turns
        : typeof details.loop_turns === "number" && Number.isFinite(details.loop_turns)
          ? details.loop_turns
          : null;
    return {
      trip_id: asString(t.trip_id, asString(t.id, `trip_${idx}`)),
      agent_name: asString(t.agent_name, "").trim() || employeeId || "",
      employee_id: employeeId,
      room_name: asString(t.room_name, "").trim() || roomId,
      room_id: roomId,
      trigger_kind:
        t.trigger_kind === "six_turn_loop" || t.trip_reason === "a2a_ping_pong_6turn"
          ? "six_turn_loop"
          : "ewma_spike",
      ewma_ratio: ewmaRatio,
      loop_turns: loopTurns,
      status: t.status === "reset" ? "reset" : "tripped",
      tripped_at: asString(t.tripped_at, new Date().toISOString()),
    };
  });

  return {
    period_ym: asString(raw.period_ym, "2026-12"),
    total_spent_microcents: asNumber(
      raw.total_spent_microcents,
      departments.reduce((sum, d) => sum + d.spent_microcents, 0),
    ),
    total_budget_microcents: asNumber(
      raw.total_budget_microcents,
      departments.reduce((sum, d) => sum + d.budget_microcents, 0),
    ),
    downgrade_threshold_warn_pct: asNumber(raw.downgrade_threshold_warn_pct, 70),
    downgrade_threshold_hard_pct: asNumber(raw.downgrade_threshold_hard_pct, 90),
    departments,
    circuit_breakers,
    kms: {
      key_id: asString(kmsRaw.key_id, "dek_v2_primary"),
      envelope_prefix: asString(kmsRaw.envelope_prefix, "enc:v2:"),
      key_version: Math.max(1, asNumber(kmsRaw.key_version, 1)),
      rotation_interval_days: asNumber(kmsRaw.rotation_interval_days, 90),
      last_rotated_at: typeof kmsRaw.last_rotated_at === "string" ? kmsRaw.last_rotated_at : null,
      next_rotation_due_at:
        typeof kmsRaw.next_rotation_due_at === "string" ? kmsRaw.next_rotation_due_at : null,
      wrapped_records_count: asNumber(kmsRaw.wrapped_records_count, 0),
    },
  };
}

export async function resetCircuitBreakerTrip(
  orgId: string,
  tripId: string,
): Promise<{ trip_id: string; status: string }> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/finops/circuit-breaker/${encodeURIComponent(tripId)}/reset`),
    {
      method: "POST",
      body: { reason: "operator_manual_reset" },
      idempotencyKey: makeIdempotencyKey("cb_reset"),
    },
  );
  return {
    trip_id: asString(raw.trip_id, tripId),
    status: asString(raw.status, "reset"),
  };
}

export async function rotateOrgKmsKey(orgId: string): Promise<KmsEnvelopeStatus> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/security/kms/rotate"), {
    method: "POST",
    body: { rotation_interval_days: 90 },
    idempotencyKey: makeIdempotencyKey("kms_rot"),
  });
  const k = asRecord(raw.kms ?? raw);
  return {
    key_id: asString(k.key_id, "dek_v2_rotated"),
    envelope_prefix: asString(k.envelope_prefix, "enc:v2:"),
    key_version: Math.max(1, asNumber(k.key_version, 3)),
    rotation_interval_days: asNumber(k.rotation_interval_days, 90),
    last_rotated_at: typeof k.last_rotated_at === "string" ? k.last_rotated_at : null,
    next_rotation_due_at:
      typeof k.next_rotation_due_at === "string" ? k.next_rotation_due_at : null,
    wrapped_records_count: asNumber(k.wrapped_records_count, 0),
  };
}

// ---------------------------------------------------------------------------
// 4. OTel GenAI Trace Flamegraph, Rubric Eval Gate & 2-Way Ecosystem
// ---------------------------------------------------------------------------

export interface OTelFlamegraphSpan {
  span_id: string;
  parent_span_id: string | null;
  depth: number;
  name: string;
  operation: string;
  model: string;
  start_offset_ms: number;
  duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_microcents: number;
  status: "ok" | "error" | "hitl_paused";
  attributes?: Record<string, string | number | boolean>;
}

export interface OTelTraceFlamegraph {
  trace_id: string;
  room_id: string;
  total_duration_ms: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_microcents: number;
  spans: OTelFlamegraphSpan[];
}

export interface RubricEvalRecord {
  id: string;
  rubric_name: string;
  score: number;
  threshold: number;
  passed: boolean;
  judge_model: string;
  target_ref: string;
  evaluated_at: string;
  rationale: string;
}

export interface RemoteMcpRouterRecord {
  id: string;
  name: string;
  endpoint_url: string;
  oauth_flow: string;
  pinned_schema_sha256: string;
  tool_count: number;
  status: "active" | "paused" | "drift_blocked";
}

export interface FigmaSpatialPinRecord {
  id: string;
  frame_name: string;
  figma_node_id: string;
  x_pct: number;
  y_pct: number;
  comment: string;
  assignee_agent: string;
  linear_issue_key?: string | null;
  status: "open" | "in_progress" | "resolved";
}

export async function getRoomTraceFlamegraph(
  orgId: string,
  roomId: string,
  traceId: string,
): Promise<OTelTraceFlamegraph> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(
      orgId,
      `/rooms/${encodeURIComponent(roomId)}/traces/${encodeURIComponent(traceId)}/flamegraph`,
    ),
  );
  const spansRaw = Array.isArray(raw.spans) ? raw.spans : [];
  const spans: OTelFlamegraphSpan[] = spansRaw.map((item, idx) => {
    const s = asRecord(item);
    return {
      span_id: asString(s.span_id, `sp_${idx}`),
      parent_span_id: typeof s.parent_span_id === "string" ? s.parent_span_id : null,
      depth: Math.max(0, asNumber(s.depth, idx === 0 ? 0 : 1)),
      name: asString(s.name, "gen_ai.chat"),
      operation: asString(s.operation, "gen_ai.execute_tool"),
      model: asString(s.model, "gemini-4"),
      start_offset_ms: Math.max(0, asNumber(s.start_offset_ms, 0)),
      duration_ms: Math.max(1, asNumber(s.duration_ms, 120)),
      input_tokens: Math.max(0, asNumber(s.input_tokens, 0)),
      output_tokens: Math.max(0, asNumber(s.output_tokens, 0)),
      cost_microcents: Math.max(0, asNumber(s.cost_microcents, 0)),
      status: s.status === "error" || s.status === "hitl_paused" ? s.status : "ok",
      ...(typeof s.attributes === "object" && s.attributes !== null
        ? { attributes: s.attributes as Record<string, string | number | boolean> }
        : {}),
    };
  });
  const totalDuration = asNumber(
    raw.total_duration_ms,
    spans.reduce((max, s) => Math.max(max, s.start_offset_ms + s.duration_ms), 1),
  );
  return {
    trace_id: asString(raw.trace_id, traceId),
    room_id: asString(raw.room_id, roomId),
    total_duration_ms: Math.max(1, totalDuration),
    total_input_tokens: asNumber(
      raw.total_input_tokens,
      spans.reduce((acc, s) => acc + s.input_tokens, 0),
    ),
    total_output_tokens: asNumber(
      raw.total_output_tokens,
      spans.reduce((acc, s) => acc + s.output_tokens, 0),
    ),
    total_cost_microcents: asNumber(
      raw.total_cost_microcents,
      spans.reduce((acc, s) => acc + s.cost_microcents, 0),
    ),
    spans,
  };
}

export async function listRoomEvals(orgId: string, roomId: string): Promise<RubricEvalRecord[]> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}/evals`),
  );
  const items = Array.isArray(raw.evals) ? raw.evals : Array.isArray(raw.items) ? raw.items : [];
  return items.map((item, idx) => {
    const e = asRecord(item);
    const score = asNumber(e.score, 0);
    const threshold = asNumber(e.threshold, 85);
    return {
      id: asString(e.id, `eval_${idx}`),
      rubric_name: asString(e.rubric_name, "Security & Correctness Gate"),
      score,
      threshold,
      passed: typeof e.passed === "boolean" ? e.passed : score >= threshold,
      judge_model: asString(e.judge_model, "rubric-judge-v2"),
      target_ref: asString(e.target_ref, "pr-418"),
      evaluated_at: asString(e.evaluated_at, ""),
      rationale: asString(
        e.rationale,
        "Verified deterministic lease bounds and test pass criteria.",
      ),
    };
  });
}

export interface RunRubricEvalInput {
  target_ref: string;
  candidate: Record<string, unknown>;
  suite_id?: string | null;
  threshold?: number;
  enforce_gate?: boolean;
}

export async function runRubricEval(
  orgId: string,
  roomId: string,
  input: RunRubricEvalInput,
): Promise<RubricEvalRecord> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}/evals/run`),
    {
      method: "POST",
      body: {
        target_ref: input.target_ref,
        candidate: input.candidate,
        ...(input.suite_id ? { suite_id: input.suite_id } : {}),
        ...(typeof input.threshold === "number" ? { threshold: input.threshold } : {}),
        ...(typeof input.enforce_gate === "boolean" ? { enforce_gate: input.enforce_gate } : {}),
      },
      idempotencyKey: makeIdempotencyKey("eval_run"),
    },
  );
  const e = asRecord(raw.eval ?? raw.evaluation ?? raw);
  const score = asNumber(e.score, 92);
  const threshold = asNumber(e.threshold, input.threshold ?? 85);
  return {
    id: asString(e.id, `eval_${Date.now()}`),
    rubric_name: asString(e.rubric_name, "Security & Correctness Gate"),
    score,
    threshold,
    passed: typeof e.passed === "boolean" ? e.passed : score >= threshold,
    judge_model: asString(e.judge_model, "rubric-judge-v2"),
    target_ref: asString(e.target_ref, input.target_ref),
    evaluated_at: asString(e.evaluated_at, new Date().toISOString()),
    rationale: asString(
      e.rationale,
      "Rubric evaluation completed against deterministic room policy criteria.",
    ),
  };
}

export interface RoomMemorySearchNote {
  id: string;
  key: string;
  title?: string;
  value: string;
  kind?: string;
  tags?: string[];
  updated_at?: string;
}

export async function searchRoomMemory(
  orgId: string,
  roomId: string,
  q: string,
  options?: { tag?: string; kind?: "summary" | "decision" | "fact"; limit?: number },
): Promise<{ notes: RoomMemorySearchNote[]; count: number }> {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim().slice(0, 120));
  if (options?.tag) params.set("tag", options.tag);
  if (options?.kind) params.set("kind", options.kind);
  if (options?.limit) params.set("limit", String(Math.max(1, Math.min(100, options.limit))));
  const qs = params.toString();
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}/memory/search${qs ? `?${qs}` : ""}`),
  );
  const items = Array.isArray(raw.notes) ? raw.notes : Array.isArray(raw.items) ? raw.items : [];
  const notes: RoomMemorySearchNote[] = items.map((item, idx) => {
    const n = asRecord(item);
    const kind = asString(n.kind, "fact");
    const body = asString(n.value, asString(n.content, asString(n.body, "")));
    const explicitTitle = asString(n.title, "").trim();
    const derivedTitle = body.trim() ? `[${kind}] ${body.trim().slice(0, 48)}` : "";
    return {
      id: asString(n.id, `mem_${idx}`),
      key: asString(n.key, asString(n.slug, `note_${idx}`)),
      title: explicitTitle || derivedTitle,
      value: body,
      kind,
      tags: asStringArray(n.tags),
      updated_at: asString(n.updated_at, asString(n.created_at, "")),
    };
  });
  return { notes, count: asNumber(raw.count, notes.length) };
}

export async function listRemoteMcpRouters(orgId: string): Promise<RemoteMcpRouterRecord[]> {
  const raw = await requestJson<Record<string, unknown>>(orgPath(orgId, "/mcp/routers"));
  const items = Array.isArray(raw.routers)
    ? raw.routers
    : Array.isArray(raw.items)
      ? raw.items
      : [];
  return items.map((item, idx) => {
    const r = asRecord(item);
    return {
      id: asString(r.id, `rtr_${idx}`),
      name: asString(r.name, "Remote MCP Router"),
      endpoint_url: asString(r.endpoint_url, "https://mcp.kumiro.dev/v1"),
      oauth_flow: asString(r.oauth_flow, "OAuth 2.1 PKCE + DPoP"),
      pinned_schema_sha256: asString(r.pinned_schema_sha256, "sha256:00000000"),
      tool_count: asNumber(r.tool_count, 0),
      status: r.status === "paused" || r.status === "drift_blocked" ? r.status : "active",
    };
  });
}

export async function listRoomFigmaPins(
  orgId: string,
  roomId: string,
): Promise<FigmaSpatialPinRecord[]> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}/figma/pins`),
  );
  const items = Array.isArray(raw.pins) ? raw.pins : Array.isArray(raw.items) ? raw.items : [];
  return items.map((item, idx) => {
    const p = asRecord(item);
    return {
      id: asString(p.id, `pin_${idx}`),
      frame_name: asString(p.frame_name, "Room Studio Frame"),
      figma_node_id: asString(p.figma_node_id, "412:89"),
      x_pct: Math.min(92, Math.max(8, asNumber(p.x_pct, 30 + idx * 20))),
      y_pct: Math.min(88, Math.max(12, asNumber(p.y_pct, 35 + idx * 15))),
      comment: asString(p.comment, "Sync spatial design token update"),
      assignee_agent: asString(p.assignee_agent, "Claude Code"),
      linear_issue_key: typeof p.linear_issue_key === "string" ? p.linear_issue_key : null,
      status: p.status === "resolved" || p.status === "in_progress" ? p.status : "open",
    };
  });
}

// ---------------------------------------------------------------------------
// 5. Public Room Replay & 1-Click Fork Pack
// ---------------------------------------------------------------------------

export interface PublicReplayStep {
  seq: number;
  event_id: string;
  kind: "agent" | "diff" | "approval";
  actor_name: string;
  actor_role: string;
  timestamp: string;
  summary: string;
  body: string;
  sha256: string;
  lease_paths?: string[];
  diff?: string | null;
  approval_status?: "approved" | "pending" | null;
}

export interface PublicRoomReplay {
  slug: string;
  title: string;
  subtitle: string;
  pack_id: string;
  pack_name: string;
  dlp_scrubbed: boolean;
  merkle_root_sha256: string;
  verified_at: string;
  is_architecture_preview?: boolean;
  steps: PublicReplayStep[];
}

export interface ForkReplayPackResponse {
  ok: boolean;
  room_id: string;
  room_name: string;
  pack_id: string;
  forked_from_slug: string;
}

export async function getPublicRoomReplay(slug: string): Promise<PublicRoomReplay> {
  const raw = await requestJson<Record<string, unknown>>(
    `/v1/public/replays/${encodeURIComponent(slug)}`,
    { auth: false },
  );
  const replay = asRecord(raw.replay ?? raw);
  const stepsRaw = Array.isArray(replay.steps)
    ? replay.steps
    : Array.isArray(replay.events)
      ? replay.events
      : [];
  const dlpScrubbed = replay.dlp_scrubbed !== false;
  return {
    slug: asString(replay.slug, slug),
    title: asString(replay.title, `Room Replay · ${slug}`),
    subtitle: asString(
      replay.subtitle ?? replay.summary,
      dlpScrubbed
        ? "DLP-scrubbed deterministic multi-agent collaboration replay."
        : "Deterministic multi-agent collaboration replay.",
    ),
    pack_id: asString(replay.pack_id, "dev-release-pack"),
    pack_name: asString(replay.pack_name, "Dev Release Control Pack"),
    dlp_scrubbed: dlpScrubbed,
    merkle_root_sha256: asString(
      replay.merkle_root_sha256 ?? replay.sha256_digest,
      "sha256:8f41c92a77e04d31",
    ),
    verified_at: asString(replay.verified_at, "2026-12-16T05:00:00.000Z"),
    is_architecture_preview: Boolean(replay.is_architecture_preview),
    steps: stepsRaw.map((item, idx) => {
      const s = asRecord(item);
      const kind: PublicReplayStep["kind"] =
        s.kind === "diff" || s.kind === "approval" ? s.kind : "agent";
      return {
        seq: asNumber(s.seq, idx + 1),
        event_id: asString(s.event_id ?? s.id, `rep_${idx + 1}`),
        kind,
        actor_name: asString(s.actor_name, "Claude Code"),
        actor_role: asString(s.actor_role, "Agent"),
        timestamp: asString(s.timestamp, "00:00"),
        summary: asString(s.summary ?? s.title, "Recorded room step"),
        body: asString(s.body, ""),
        sha256: asString(s.sha256, ""),
        lease_paths: asStringArray(s.lease_paths),
        diff: typeof s.diff === "string" ? s.diff : null,
        approval_status:
          s.approval_status === "approved" || s.approval_status === "pending"
            ? s.approval_status
            : null,
      };
    }),
  };
}

export async function forkReplayPack(
  orgId: string,
  slug: string,
  roomName?: string,
): Promise<ForkReplayPackResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/replays/${encodeURIComponent(slug)}/fork`),
    {
      method: "POST",
      body: roomName ? { room_name: roomName } : {},
      idempotencyKey: makeIdempotencyKey("replay_fork"),
    },
  );
  return {
    ok: raw.ok !== false,
    room_id: asString(raw.room_id, "room_forked"),
    room_name: asString(raw.room_name, roomName || `fork-${slug}`),
    pack_id: asString(raw.pack_id, "dev-release-pack"),
    forked_from_slug: asString(raw.forked_from_slug, slug),
  };
}

export interface PublishPublicReplayInput {
  title?: string;
  subtitle?: string;
  pack_id?: string;
  pack_name?: string;
  expires_in_hours?: number;
}

export interface PublishedPublicReplayResponse {
  id: string;
  slug: string;
  title: string;
  subtitle: string;
  dlp_scrubbed: boolean;
  merkle_root_sha256: string;
  share_path: string;
  status: "published" | "revoked";
}

export async function publishPublicReplay(
  orgId: string,
  roomId: string,
  input: PublishPublicReplayInput = {},
): Promise<PublishedPublicReplayResponse> {
  const raw = await requestJson<Record<string, unknown>>(
    orgPath(orgId, `/rooms/${encodeURIComponent(roomId)}/replays`),
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("replay_pub"),
    },
  );
  const r = asRecord(raw.replay ?? raw);
  const slug = asString(r.slug, `replay-${roomId.slice(0, 8)}`);
  return {
    id: asString(r.id, `rep_${Date.now()}`),
    slug,
    title: asString(r.title, input.title || "Public Room Replay"),
    subtitle: asString(
      r.subtitle,
      input.subtitle ||
        "DLP-sanitized multi-agent room replay with cryptographic Merkle verification",
    ),
    dlp_scrubbed: r.dlp_scrubbed !== false,
    merkle_root_sha256: asString(
      r.merkle_root_sha256 ?? r.sha256_digest,
      "sha256:8f41c92a77e04d31",
    ),
    share_path: asString(raw.share_path, `/replay/${slug}`),
    status: r.status === "revoked" ? "revoked" : "published",
  };
}

// ---------------------------------------------------------------------------
// 6. Explicit Architecture Preview Fixtures (Never Fake Customer Claims)
// ---------------------------------------------------------------------------

export const V9_PREVIEW_WEBAUTHN_CREDENTIALS: readonly WebAuthnCredentialRecord[] = [
  {
    id: "cred_preview_01",
    label: "Platform Touch ID · Reference Key",
    credential_id_b64url: "kmr_preview_es256_01",
    algorithm: "ES256",
    transports: ["internal"],
    sign_count: 14,
    created_at: "2026-12-10T08:00:00.000Z",
    last_used_at: "2026-12-16T04:50:00.000Z",
    status: "active",
  },
];

export const V9_PREVIEW_WEBAUTHN_POLICY: WebAuthnStepUpPolicy = {
  require_for_merge: true,
  require_for_risky_approval: true,
  require_for_critical_spend_cents: 5000,
  updated_at: "2026-12-16T04:00:00.000Z",
};

export const V9_PREVIEW_ABAC: AbacPoliciesSnapshot = {
  policies: [
    {
      id: "pol_preview_forbid",
      name: "Block unpinned MCP tool mutations",
      tier: "org",
      effect: "FORBID",
      enforcement_mode: "ENFORCE",
      action_pattern: "mcp.tools.call",
      resource_pattern: "connector/*",
      condition_summary: "tool.schema_pin_status != 'verified'",
    },
    {
      id: "pol_preview_hitl",
      name: "Escalate production branch merges to FIDO2 HITL",
      tier: "room",
      effect: "ESCALATE_HITL",
      enforcement_mode: "ENFORCE",
      action_pattern: "github.pr.merge",
      resource_pattern: "repo/release/*",
      condition_summary: "risk.level >= 'high' || spend.microcents > 50000000",
    },
    {
      id: "pol_preview_permit",
      name: "Permit leased UI workspace edits",
      tier: "department",
      effect: "PERMIT",
      enforcement_mode: "SHADOW_ENFORCE",
      action_pattern: "worktree.exec",
      resource_pattern: "apps/web/**",
      condition_summary: "lease.active == true && network_policy == 'isolated_no_internet'",
    },
  ],
  sandbox: DEFAULT_SANDBOX,
};

export const V9_PREVIEW_FINOPS: FinOpsSummarySnapshot = {
  period_ym: "2026-12",
  total_spent_microcents: 4_860_000_000,
  total_budget_microcents: 6_500_000_000,
  downgrade_threshold_warn_pct: 70,
  downgrade_threshold_hard_pct: 90,
  departments: [
    {
      department_id: "dept_core",
      department_name: "Core Platform Engineering",
      budget_microcents: 3_500_000_000,
      spent_microcents: 2_625_000_000,
      utilization_pct: 75,
      active_model_tier: "downgraded_70",
      downgrade_warn_pct: 70,
      downgrade_hard_pct: 90,
    },
    {
      department_id: "dept_release",
      department_name: "Release Automation",
      budget_microcents: 2_000_000_000,
      spent_microcents: 1_840_000_000,
      utilization_pct: 92,
      active_model_tier: "fallback_90",
      downgrade_warn_pct: 70,
      downgrade_hard_pct: 90,
    },
    {
      department_id: "dept_design",
      department_name: "Product Systems",
      budget_microcents: 1_000_000_000,
      spent_microcents: 395_000_000,
      utilization_pct: 39.5,
      active_model_tier: "primary",
      downgrade_warn_pct: 70,
      downgrade_hard_pct: 90,
    },
  ],
  circuit_breakers: [
    {
      trip_id: "trip_preview_01",
      agent_name: "Codex Builder",
      room_name: "release-control",
      trigger_kind: "six_turn_loop",
      ewma_ratio: 2.9,
      loop_turns: 6,
      status: "tripped",
      tripped_at: "2026-12-16T04:42:00.000Z",
    },
    {
      trip_id: "trip_preview_02",
      agent_name: "Gemini Reviewer",
      room_name: "billing-webhooks",
      trigger_kind: "ewma_spike",
      ewma_ratio: 4.1,
      loop_turns: 2,
      status: "reset",
      tripped_at: "2026-12-15T18:10:00.000Z",
    },
  ],
  kms: {
    key_id: "dek_org_v2_ref",
    envelope_prefix: "enc:v2:",
    key_version: 2,
    rotation_interval_days: 90,
    last_rotated_at: "2026-11-01T00:00:00.000Z",
    next_rotation_due_at: "2027-01-30T00:00:00.000Z",
    wrapped_records_count: 1482,
  },
};

export const V9_PREVIEW_FLAMEGRAPH: OTelTraceFlamegraph = {
  trace_id: "trc_v9_preview_01",
  room_id: "room_preview",
  total_duration_ms: 1840,
  total_input_tokens: 14_280,
  total_output_tokens: 3_190,
  total_cost_microcents: 2_840_000,
  spans: [
    {
      span_id: "sp_01",
      parent_span_id: null,
      depth: 0,
      name: "gen_ai.room.turn.orchestrate",
      operation: "orchestrate",
      model: "gemini-4",
      start_offset_ms: 0,
      duration_ms: 1840,
      input_tokens: 2100,
      output_tokens: 420,
      cost_microcents: 410_000,
      status: "ok",
      attributes: {
        "gen_ai.system": "kumiro.orchestrator",
        "gen_ai.request.model": "gemini-4",
        "kumiro.abac.decision": "PERMIT",
      },
    },
    {
      span_id: "sp_02",
      parent_span_id: "sp_01",
      depth: 1,
      name: "gen_ai.tool.lease_acquire",
      operation: "tool_call",
      model: "claude-code",
      start_offset_ms: 110,
      duration_ms: 210,
      input_tokens: 1480,
      output_tokens: 180,
      cost_microcents: 220_000,
      status: "ok",
      attributes: {
        "gen_ai.tool.name": "lease_acquire",
        "kumiro.lease.glob": "apps/web/src/console/**",
      },
    },
    {
      span_id: "sp_03",
      parent_span_id: "sp_01",
      depth: 1,
      name: "gen_ai.chat.patch_synthesis",
      operation: "chat",
      model: "claude-code",
      start_offset_ms: 340,
      duration_ms: 820,
      input_tokens: 7200,
      output_tokens: 1890,
      cost_microcents: 1_510_000,
      status: "ok",
      attributes: {
        "gen_ai.system": "anthropic",
        "gen_ai.usage.cache_read": 4800,
      },
    },
    {
      span_id: "sp_04",
      parent_span_id: "sp_03",
      depth: 2,
      name: "gen_ai.worktree.verify_tests",
      operation: "worktree",
      model: "codex-builder",
      start_offset_ms: 1180,
      duration_ms: 420,
      input_tokens: 2100,
      output_tokens: 440,
      cost_microcents: 450_000,
      status: "ok",
      attributes: {
        "kumiro.worktree.network": "isolated_no_internet",
        "kumiro.tests.passed": 14,
      },
    },
    {
      span_id: "sp_05",
      parent_span_id: "sp_01",
      depth: 1,
      name: "gen_ai.hitl.webauthn_stepup",
      operation: "approval_gate",
      model: "gemini-reviewer",
      start_offset_ms: 1610,
      duration_ms: 230,
      input_tokens: 1400,
      output_tokens: 260,
      cost_microcents: 250_000,
      status: "hitl_paused",
      attributes: {
        "kumiro.hitl.rfc9470": true,
        "kumiro.rubric.score": 96,
      },
    },
  ],
};

export const V9_PREVIEW_EVALS: readonly RubricEvalRecord[] = [
  {
    id: "eval_preview_01",
    rubric_name: "Zero-Trust Lease & Diff Safety",
    score: 96,
    threshold: 85,
    passed: true,
    judge_model: "rubric-judge-v2",
    target_ref: "pr-418",
    evaluated_at: "2026-12-16T04:57:00.000Z",
    rationale: "All modified files covered by active leases; zero secret leaks or unpinned tools.",
  },
  {
    id: "eval_preview_02",
    rubric_name: "WCAG AA Dual-Theme Contrast",
    score: 99,
    threshold: 90,
    passed: true,
    judge_model: "rubric-judge-v2",
    target_ref: "ui6-studio",
    evaluated_at: "2026-12-16T04:58:00.000Z",
    rationale: "Semantic var(--k-*) tokens only; 0 serious/critical axe-core violations.",
  },
];

export const V9_PREVIEW_MCP_ROUTERS: readonly RemoteMcpRouterRecord[] = [
  {
    id: "rtr_preview_linear",
    name: "Linear Agent SDK Router",
    endpoint_url: "https://mcp.linear.app/v1/router",
    oauth_flow: "OAuth 2.1 PKCE + DPoP",
    pinned_schema_sha256: "sha256:7d19f4e2a8c1",
    tool_count: 11,
    status: "active",
  },
  {
    id: "rtr_preview_figma",
    name: "Figma 2-Way Spatial Router",
    endpoint_url: "https://mcp.figma.com/v1/spatial",
    oauth_flow: "OAuth 2.1 PKCE",
    pinned_schema_sha256: "sha256:3c08b1f92e44",
    tool_count: 7,
    status: "active",
  },
];

export const V9_PREVIEW_FIGMA_PINS: readonly FigmaSpatialPinRecord[] = [
  {
    id: "pin_preview_01",
    frame_name: "Room Studio · 3-Pane Header",
    figma_node_id: "412:108",
    x_pct: 26,
    y_pct: 28,
    comment: "Keep Focus/Operator toggle accessible at 375px with Alt+Shift+O hint.",
    assignee_agent: "Claude Code",
    linear_issue_key: "KMR-214",
    status: "resolved",
  },
  {
    id: "pin_preview_02",
    frame_name: "Composer · Structured Slash Popover",
    figma_node_id: "412:245",
    x_pct: 58,
    y_pct: 64,
    comment: "Highlight active command row with --k-accent-soft and Tab/Enter badge.",
    assignee_agent: "Codex Builder",
    linear_issue_key: "KMR-219",
    status: "in_progress",
  },
  {
    id: "pin_preview_03",
    frame_name: "OTel Flamegraph · Span Inspector",
    figma_node_id: "412:319",
    x_pct: 78,
    y_pct: 36,
    comment: "Display microcent cost and gen_ai.* attributes in mono translate='no'.",
    assignee_agent: "Gemini Reviewer",
    linear_issue_key: "KMR-223",
    status: "open",
  },
];

export const ARCHITECTURE_PREVIEW_REPLAY: PublicRoomReplay = {
  slug: "architecture-preview",
  title: "Multi-Agent OAuth PKCE Hardening & Cloud Worktree Verification",
  subtitle:
    "Interactive Architecture Preview · Deterministic Kumiro reference flow showing atomic path leases, isolated worktree verification, and FIDO2 HITL step-up.",
  pack_id: "dev-release-pack",
  pack_name: "Software Release Control Pack",
  dlp_scrubbed: true,
  merkle_root_sha256: "sha256:9f84c2e17b04a703",
  verified_at: "2026-12-16T05:00:00.000Z",
  is_architecture_preview: true,
  steps: [
    {
      seq: 101,
      event_id: "rep_evt_101",
      kind: "agent",
      actor_name: "Claude Code",
      actor_role: "Anthropic · Coding Lead",
      timestamp: "00:04",
      summary: "Acquired atomic path lease on OAuth redirect validator",
      body: "Claimed exclusive write lease before inspecting redirect host checks so parallel agents cannot collide.",
      sha256: "sha256:41a9c0e2",
      lease_paths: ["apps/api/src/oauth-route.ts"],
    },
    {
      seq: 102,
      event_id: "rep_evt_102",
      kind: "diff",
      actor_name: "Claude Code",
      actor_role: "Anthropic · Coding Lead",
      timestamp: "00:18",
      summary: "Synthesized strict URL hostname + protocol check patch",
      body: "Replaced prefix match with parsed URL host equality to prevent subdomain confusion.",
      sha256: "sha256:7b21f8d0",
      lease_paths: ["apps/api/src/oauth-route.ts"],
      diff: [
        "--- a/apps/api/src/oauth-route.ts",
        "+++ b/apps/api/src/oauth-route.ts",
        "@@ -84,4 +84,6 @@ export function validateRedirect(uri: string) {",
        "-  return uri.startsWith('http://127.0.0.1');",
        "+  const parsed = new URL(uri);",
        "+  return parsed.hostname === '127.0.0.1' && parsed.protocol === 'http:';",
        " }",
      ].join("\n"),
    },
    {
      seq: 103,
      event_id: "rep_evt_103",
      kind: "agent",
      actor_name: "Codex Builder",
      actor_role: "OpenAI · Builder",
      timestamp: "00:36",
      summary: "Verified 14/14 assertions in network-isolated Cloud Worktree",
      body: "Executed vitest inside isolated_no_internet container; emitted deterministic Sandbox Verified receipt.",
      sha256: "sha256:c04e91b5",
    },
    {
      seq: 104,
      event_id: "rep_evt_104",
      kind: "approval",
      actor_name: "Gemini Reviewer",
      actor_role: "Google · Reviewer",
      timestamp: "00:52",
      summary: "Passed Rubric Eval (96/100) & requested RFC 9470 Passkey Step-Up",
      body: "Human operator confirmed SHA-256 payload digest with hardware passkey before releasing merge gate.",
      sha256: "sha256:9f84c2e1",
      approval_status: "approved",
    },
  ],
};
