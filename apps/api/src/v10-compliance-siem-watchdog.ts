import { isId, redactSecrets, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { resolveHttpPrincipal } from "./http-principal";
import { bumped, limitedBody } from "./platform-control";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { canonicalizeJcs } from "./v9-agent-firewall";
import {
  computeMerkleInclusionProof,
  computeMerkleLeafHashHex,
  computeMerkleTreeHeadHex,
  verifyMerkleInclusionProof,
  verifyMerkleSthEd25519Signature,
} from "./v9-dpop-merkle-admin2";
import { decryptOrgEnvelopeV2, encryptOrgEnvelopeV2, KmsEnvelopeError } from "./v9-finops-kms-v2";
import {
  appendImmutableAuditEvent,
  resolveAuditChainKey,
  verifyImmutableAuditChain,
  type ImmutableAuditActorType,
} from "./w1-audit-log";
import {
  enforceW7RoomRbacIfEnabled,
  isOrgAbuseLocked,
  resolveW7HumanRole,
} from "./w7-team-enterprise-growth";
import {
  createIpPinnedFetch,
  EgressDnsRebindError,
  hmacSha256Hex,
  resolveAndPinSafeEgressTarget,
  timingSafeEqualHex,
} from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

type V10ComplianceEnv = Env & {
  MERKLE_SIGNING_KEY_PKCS8_B64?: string;
  ENV?: string;
  ENVIRONMENT?: string;
  ARTIFACTS?: R2Bucket;
};

// ============================================================================
// Constants & Types
// ============================================================================

export type ComplianceFramework = "all" | "eu_ai_act" | "soc2_type2" | "iso_42001";
export type ComplianceFormat = "json" | "markdown" | "both";
export type SiemProvider = "datadog" | "splunk_hec" | "panther" | "generic_ocsf" | "r2_worm";
export type SiemSinkStatus = "active" | "paused" | "circuit_open";
export type WatchdogIncidentKind =
  "orphaned_task" | "dag_cycle" | "expired_lease" | "stuck_turn" | "failed_parent_stranded";
export type WatchdogSimulateFault = "orphaned_task" | "dag_cycle" | "expired_lease" | "stuck_turn";

const COMPLIANCE_FRAMEWORKS = new Set<ComplianceFramework>([
  "all",
  "eu_ai_act",
  "soc2_type2",
  "iso_42001",
]);
const COMPLIANCE_FORMATS = new Set<ComplianceFormat>(["json", "markdown", "both"]);
const SIEM_PROVIDERS = new Set<SiemProvider>([
  "datadog",
  "splunk_hec",
  "panther",
  "generic_ocsf",
  "r2_worm",
]);
const WATCHDOG_INCIDENT_KINDS = new Set<WatchdogIncidentKind>([
  "orphaned_task",
  "dag_cycle",
  "expired_lease",
  "stuck_turn",
  "failed_parent_stranded",
]);
const WATCHDOG_SIMULATE_FAULTS = new Set<WatchdogSimulateFault>([
  "orphaned_task",
  "dag_cycle",
  "expired_lease",
  "stuck_turn",
]);

const BUNDLE_ID_RE = /^ceb_[0-9a-f]{32}$/;
const SIEM_SINK_ID_RE = /^siem_[0-9a-f]{32}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_R2_PREFIX_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,180}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const RESERVED_SIEM_AUTH_HEADERS = new Set([
  "host",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
]);

const MAX_JSON_BODY_BYTES = 131_072;
const MAX_MERKLE_AUDIT_ROWS = 2_000;
const MAX_HIGH_SEVERITY_PROOFS = 10;
const COMPLIANCE_BUNDLE_RPM = 6;
const SIEM_CIRCUIT_OPEN_THRESHOLD = 5;
const SIEM_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_STUCK_TURN_TIMEOUT_SECONDS = 300;
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const HIGH_SEVERITY_AUDIT_CATEGORIES = new Set([
  "privacy.delete",
  "role.change",
  "token.revoke",
  "token.rotate",
  "data.export",
  "task.approval",
]);

const FIREWALL_TAINT_DRIFT_ACTION_RE = /^(?:v\d+\.)?(?:firewall|taint|drift)\./i;

export interface AuditLogOcsfInput {
  id: string;
  org_id: string;
  seq: number;
  prev_hash: string;
  entry_hash: string;
  actor_type: string;
  actor_id: string;
  category: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata_json: string;
  ip_hash: string | null;
  created_at: string;
}

export interface OcsfV1_1Event {
  version: "1.1.0";
  metadata: {
    version: "1.1.0";
    product: {
      name: string;
      vendor_name: string;
      uid: string;
    };
    uid: string;
    log_name: string;
  };
  category_uid: number;
  category_name: string;
  class_uid: number;
  class_name: string;
  activity_id: number;
  activity_name: string;
  type_uid: number;
  severity_id: number;
  severity: string;
  status_id: number;
  status: string;
  time: number;
  time_dt: string;
  message: string;
  actor: {
    user: {
      uid: string;
      type: string;
    };
    org: {
      uid: string;
    };
  };
  api: {
    operation: string;
    service: {
      name: string;
    };
  };
  resources: Array<{
    uid: string;
    type: string;
  }>;
  src_endpoint?: {
    ip: string;
  };
  unmapped: {
    kumiro_audit: {
      seq: number;
      prev_hash: string;
      entry_hash: string;
      category: string;
      action: string;
      org_id: string;
    };
    metadata: Record<string, unknown>;
  };
}

export interface WatchdogGraphEdge {
  from: string;
  to: string;
}

export interface V10ComplianceBundleRow {
  id: string;
  org_id: string;
  framework: ComplianceFramework;
  window_days: number;
  window_start: string;
  window_end: string;
  merkle_checkpoint_id: string | null;
  merkle_root_sha256: string;
  abac_digest_sha256: string;
  bundle_jcs_sha256: string;
  ed25519_pub_b64: string;
  bundle_sig_b64: string;
  r2_worm_key: string | null;
  summary_json: string;
  markdown_report: string;
  created_by: string;
  created_at: string;
}

export interface V10SiemSinkRow {
  id: string;
  org_id: string;
  name: string;
  provider: SiemProvider;
  endpoint_url: string | null;
  r2_prefix: string | null;
  auth_header_name: string;
  auth_secret_enc: string | null;
  signing_secret_enc: string;
  min_severity_id: number;
  cursor_seq: number;
  consecutive_failures: number;
  status: SiemSinkStatus;
  last_delivered_at: string | null;
  last_error_code: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface V10WatchdogIncidentRow {
  id: string;
  org_id: string;
  room_id: string;
  incident_kind: WatchdogIncidentKind;
  target_id: string;
  previous_employee_id: string | null;
  reassigned_employee_id: string | null;
  revoked_tokens_count: number;
  escalation_approval_id: string | null;
  resolution_action: string;
  details_json: string;
  receipt_sha256: string;
  created_at: string;
}

interface MerkleInclusionProofRecord {
  seq: number;
  id: string;
  category: string;
  action: string;
  created_at: string;
  entry_hash: string;
  leaf_index: number;
  leaf_hash_hex: string;
  tree_size: number;
  root_hash_hex: string;
  audit_path: string[];
}

// ============================================================================
// Pure Utilities & Cryptographic Helpers
// ============================================================================

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin);
}

function decodeFlexibleBase64(raw: string): Uint8Array | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replaceAll("-", "+").replaceAll("_", "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) {
    return null;
  }
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function sameConstantTimeString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback to empty object when malformed.
  }
  return {};
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    }
  } catch {
    // Fallback to empty array.
  }
  return [];
}

function setSecurityHeaders(c: Ctx): void {
  c.header("cache-control", "no-store");
  c.header("x-content-type-options", "nosniff");
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 429 | 500 | 502 | 503,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): Response {
  setSecurityHeaders(c);
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
        ...(extra ?? {}),
      },
    },
    status,
  );
}

async function readJsonObjectBody(
  c: Ctx,
  options: { allowEmpty?: boolean; maxBytes?: number } = {},
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const maxBytes = options.maxBytes ?? MAX_JSON_BODY_BYTES;
  const raw = await limitedBody(c.req.raw, maxBytes);
  if (raw === null) {
    return {
      ok: false,
      response: jsonErr(c, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds size limit."),
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (options.allowEmpty) {
      return { ok: true, data: {} };
    }
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "JSON object body is required."),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Malformed JSON request body."),
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      response: jsonErr(c, 400, "INVALID_INPUT", "Request body must be a JSON object."),
    };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

class ComplianceSigningKeyError extends Error {
  constructor(
    readonly code: "MERKLE_SIGNING_KEY_UNCONFIGURED" | "MERKLE_SIGNING_KEY_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "ComplianceSigningKeyError";
  }
}

const LOCAL_DEV_TEST_ENVS = new Set(["local", "test", "development", "vitest"]);

function isLocalDevOrTestEnv(env: V10ComplianceEnv): boolean {
  const environment =
    typeof env.ENVIRONMENT === "string" ? env.ENVIRONMENT.trim().toLowerCase() : "";
  const runtimeEnv = typeof env.ENV === "string" ? env.ENV.trim().toLowerCase() : "";
  const environmentAllowed = environment === "" || LOCAL_DEV_TEST_ENVS.has(environment);
  const runtimeEnvAllowed = runtimeEnv === "" || LOCAL_DEV_TEST_ENVS.has(runtimeEnv);
  return environmentAllowed && runtimeEnvAllowed;
}

let deterministicDevEd25519SignerPromise: Promise<{
  privateKey: CryptoKey;
  publicKeySpkiB64: string;
}> | null = null;

async function derivePublicSpkiFromEd25519PrivateKey(privateKey: CryptoKey): Promise<string> {
  const exportedJwk = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  if (typeof exportedJwk.x !== "string") {
    throw new ComplianceSigningKeyError(
      "MERKLE_SIGNING_KEY_INVALID",
      "Ed25519 public component could not be derived from signing key.",
    );
  }
  const pubKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x: exportedJwk.x, ext: true },
    { name: "Ed25519" },
    true,
    ["verify"],
  );
  const spkiBuf = new Uint8Array((await crypto.subtle.exportKey("spki", pubKey)) as ArrayBuffer);
  return bytesToBase64(spkiBuf);
}

async function resolveComplianceEd25519Signer(env: V10ComplianceEnv): Promise<{
  privateKey: CryptoKey;
  publicKeySpkiB64: string;
}> {
  const configuredPkcs8 =
    typeof env.MERKLE_SIGNING_KEY_PKCS8_B64 === "string"
      ? env.MERKLE_SIGNING_KEY_PKCS8_B64.trim()
      : "";

  if (configuredPkcs8.length > 0) {
    const pkcs8Bytes = decodeFlexibleBase64(configuredPkcs8);
    if (!pkcs8Bytes) {
      throw new ComplianceSigningKeyError(
        "MERKLE_SIGNING_KEY_INVALID",
        "MERKLE_SIGNING_KEY_PKCS8_B64 is not valid base64 PKCS#8.",
      );
    }
    let privateKey: CryptoKey;
    try {
      privateKey = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8Bytes as BufferSource,
        { name: "Ed25519" },
        true,
        ["sign"],
      );
    } catch {
      throw new ComplianceSigningKeyError(
        "MERKLE_SIGNING_KEY_INVALID",
        "MERKLE_SIGNING_KEY_PKCS8_B64 could not be imported as an Ed25519 PKCS#8 private key.",
      );
    }
    const publicKeySpkiB64 = await derivePublicSpkiFromEd25519PrivateKey(privateKey);
    return { privateKey, publicKeySpkiB64 };
  }

  if (!isLocalDevOrTestEnv(env)) {
    throw new ComplianceSigningKeyError(
      "MERKLE_SIGNING_KEY_UNCONFIGURED",
      "MERKLE_SIGNING_KEY_PKCS8_B64 must be configured in non-local environments.",
    );
  }

  if (!deterministicDevEd25519SignerPromise) {
    deterministicDevEd25519SignerPromise = (async () => {
      try {
        const seed = new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode("kumiro:v10:dev-test:compliance-ed25519-key:v1"),
          ),
        );
        const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.byteLength + seed.byteLength);
        pkcs8.set(ED25519_PKCS8_PREFIX, 0);
        pkcs8.set(seed, ED25519_PKCS8_PREFIX.byteLength);
        const privateKey = await crypto.subtle.importKey(
          "pkcs8",
          pkcs8 as BufferSource,
          { name: "Ed25519" },
          true,
          ["sign"],
        );
        const publicKeySpkiB64 = await derivePublicSpkiFromEd25519PrivateKey(privateKey);
        return { privateKey, publicKeySpkiB64 };
      } catch {
        const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
          "sign",
          "verify",
        ])) as CryptoKeyPair;
        const spkiBuf = new Uint8Array(
          (await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
        );
        return {
          privateKey: pair.privateKey,
          publicKeySpkiB64: bytesToBase64(spkiBuf),
        };
      }
    })();
  }

  return deterministicDevEd25519SignerPromise;
}

// ============================================================================
// Pure Exported Algorithms: OCSF v1.1 Mapper & Tarjan SCC Cycle Detector
// ============================================================================

const OCSF_SEVERITY_LABELS: Record<number, string> = {
  1: "Informational",
  2: "Low",
  3: "Medium",
  4: "High",
  5: "Critical",
  6: "Fatal",
};

/**
 * Maps an `org_immutable_audit_logs` row into an OCSF v1.1.0 event with chain integrity
 * metadata attached under `unmapped.kumiro_audit`.
 */
export function mapAuditEventToOcsfV1_1(row: AuditLogOcsfInput): OcsfV1_1Event {
  const action = (row.action ?? "").trim();
  const category = (row.category ?? "").trim();
  const actionLower = action.toLowerCase();

  let categoryUid: number;
  let categoryName: string;
  let classUid: number;
  let className: string;
  let activityId: number;
  let activityName: string;
  let severityId: number;

  if (FIREWALL_TAINT_DRIFT_ACTION_RE.test(action)) {
    categoryUid = 2;
    categoryName = "Findings";
    classUid = 2006;
    className = "Data Security Finding";
    activityId = 1;
    activityName = "Create";
    severityId =
      actionLower.includes("blocked") ||
      actionLower.includes("drift") ||
      actionLower.includes("high_risk")
        ? 4
        : 3;
  } else if (category === "auth.login") {
    categoryUid = 3;
    categoryName = "Identity & Access Management";
    classUid = 3002;
    className = "Authentication";
    activityId = 1;
    activityName = "Logon";
    severityId = actionLower.includes("fail") || actionLower.includes("denied") ? 3 : 2;
  } else if (category === "role.change") {
    categoryUid = 3;
    categoryName = "Identity & Access Management";
    classUid = 3001;
    className = "Account Change";
    activityId = 6;
    activityName = "Attach Policy";
    severityId = 3;
  } else if (
    category === "token.issue" ||
    category === "token.revoke" ||
    category === "token.rotate"
  ) {
    categoryUid = 3;
    categoryName = "Identity & Access Management";
    classUid = 3003;
    className = "Authorize Session";
    if (category === "token.revoke") {
      activityId = 3;
      activityName = "Revoke";
      severityId = 3;
    } else if (category === "token.rotate") {
      activityId = 2;
      activityName = "Update";
      severityId = 3;
    } else {
      activityId = 1;
      activityName = "Assign Privileges";
      severityId = 2;
    }
  } else {
    categoryUid = 6;
    categoryName = "Application Activity";
    classUid = 6003;
    className = "API Activity";
    if (category === "privacy.delete") {
      activityId = 4;
      activityName = "Delete";
      severityId = 4;
    } else if (category === "data.export") {
      activityId = 2;
      activityName = "Read";
      severityId = 3;
    } else if (category === "task.approval") {
      activityId = 3;
      activityName = "Update";
      severityId = actionLower.includes("watchdog.") ? 3 : 2;
    } else if (category === "billing.event") {
      activityId = 3;
      activityName = "Update";
      severityId = 2;
    } else {
      activityId = 99;
      activityName = "Other";
      severityId = 1;
    }
  }

  const parsedTimeMs = Date.parse(row.created_at);
  const timeMs = Number.isFinite(parsedTimeMs) ? parsedTimeMs : 0;
  const isFailure =
    actionLower.includes("blocked") ||
    actionLower.includes("denied") ||
    actionLower.includes("failed") ||
    actionLower.includes("reject");

  const safeMetadata = safeParseJsonObject(redactSecrets(row.metadata_json || "{}"));

  const event: OcsfV1_1Event = {
    version: "1.1.0",
    metadata: {
      version: "1.1.0",
      product: {
        name: "Kumiro",
        vendor_name: "Kumiro",
        uid: "kumiro-api",
      },
      uid: row.id,
      log_name: "org_immutable_audit_logs",
    },
    category_uid: categoryUid,
    category_name: categoryName,
    class_uid: classUid,
    class_name: className,
    activity_id: activityId,
    activity_name: activityName,
    type_uid: classUid * 100 + activityId,
    severity_id: severityId,
    severity: OCSF_SEVERITY_LABELS[severityId] ?? "Informational",
    status_id: isFailure ? 2 : 1,
    status: isFailure ? "Failure" : "Success",
    time: timeMs,
    time_dt: row.created_at,
    message: `${category}:${action}`,
    actor: {
      user: {
        uid: row.actor_id,
        type: row.actor_type,
      },
      org: {
        uid: row.org_id,
      },
    },
    api: {
      operation: action,
      service: {
        name: "kumiro-api",
      },
    },
    resources: row.target_id
      ? [
          {
            uid: row.target_id,
            type: row.target_type ?? "resource",
          },
        ]
      : [],
    unmapped: {
      kumiro_audit: {
        seq: row.seq,
        prev_hash: row.prev_hash,
        entry_hash: row.entry_hash,
        category,
        action,
        org_id: row.org_id,
      },
      metadata: safeMetadata,
    },
  };

  if (row.ip_hash) {
    event.src_endpoint = { ip: `hash:${row.ip_hash}` };
  }

  return event;
}

/**
 * Iterative O(V + E) Tarjan Strongly Connected Components cycle detector.
 * Returns every SCC with >= 2 nodes or a self-loop, sorted deterministically.
 */
export function detectTarjanSccCycles(edges: ReadonlyArray<WatchdogGraphEdge>): string[][] {
  const adjacency = new Map<string, Set<string>>();
  const selfLoops = new Set<string>();

  for (const edge of edges) {
    const from = edge.from.trim();
    const to = edge.to.trim();
    if (!from || !to) continue;
    let neighbors = adjacency.get(from);
    if (!neighbors) {
      neighbors = new Set<string>();
      adjacency.set(from, neighbors);
    }
    neighbors.add(to);
    if (!adjacency.has(to)) {
      adjacency.set(to, new Set<string>());
    }
    if (from === to) {
      selfLoops.add(from);
    }
  }

  const sortedNodes = [...adjacency.keys()].sort();
  const sortedNeighbors = new Map<string, string[]>();
  for (const node of sortedNodes) {
    sortedNeighbors.set(node, [...(adjacency.get(node) ?? [])].sort());
  }

  let nextIndex = 0;
  const indexMap = new Map<string, number>();
  const lowlinkMap = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const cycles: string[][] = [];

  type Frame = { node: string; neighbors: string[]; cursor: number };

  for (const startNode of sortedNodes) {
    if (indexMap.has(startNode)) continue;

    indexMap.set(startNode, nextIndex);
    lowlinkMap.set(startNode, nextIndex);
    nextIndex += 1;
    tarjanStack.push(startNode);
    onStack.add(startNode);

    const callStack: Frame[] = [
      {
        node: startNode,
        neighbors: sortedNeighbors.get(startNode) ?? [],
        cursor: 0,
      },
    ];

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.cursor < frame.neighbors.length) {
        const neighbor = frame.neighbors[frame.cursor]!;
        frame.cursor += 1;

        if (!indexMap.has(neighbor)) {
          indexMap.set(neighbor, nextIndex);
          lowlinkMap.set(neighbor, nextIndex);
          nextIndex += 1;
          tarjanStack.push(neighbor);
          onStack.add(neighbor);
          callStack.push({
            node: neighbor,
            neighbors: sortedNeighbors.get(neighbor) ?? [],
            cursor: 0,
          });
        } else if (onStack.has(neighbor)) {
          const curLow = lowlinkMap.get(frame.node)!;
          const neighborIdx = indexMap.get(neighbor)!;
          if (neighborIdx < curLow) {
            lowlinkMap.set(frame.node, neighborIdx);
          }
        }
      } else {
        callStack.pop();
        const node = frame.node;
        const nodeLow = lowlinkMap.get(node)!;
        const nodeIdx = indexMap.get(node)!;

        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!.node;
          const parentLow = lowlinkMap.get(parent)!;
          if (nodeLow < parentLow) {
            lowlinkMap.set(parent, nodeLow);
          }
        }

        if (nodeLow === nodeIdx) {
          const component: string[] = [];
          while (tarjanStack.length > 0) {
            const member = tarjanStack.pop()!;
            onStack.delete(member);
            component.push(member);
            if (member === node) break;
          }
          if (component.length >= 2 || (component.length === 1 && selfLoops.has(component[0]!))) {
            component.sort();
            cycles.push(component);
          }
        }
      }
    }
  }

  cycles.sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""));
  return cycles;
}

// ============================================================================
// Authorization Helpers (Org Owner/Admin + W7 RBAC Parity, Room Watchdog Auth)
// ============================================================================

async function requireHumanOrgComplianceAdmin(
  c: Ctx,
): Promise<{ ok: true; orgId: string; userId: string } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "security.audit",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
      };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Human session is required."),
      };
    }
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "Active owner or admin human session is required."),
    };
  }

  if (principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Compliance and SIEM routes require a human operator.",
      ),
    };
  }

  if (await isOrgAbuseLocked(c.env.DB, orgId)) {
    return {
      ok: false,
      response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
    };
  }

  const [orgRow, memberRow, described] = await Promise.all([
    c.env.DB.prepare(
      `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active' LIMIT 1`,
    )
      .bind(orgId)
      .first<{ created_by_user_id: string }>(),
    c.env.DB.prepare(
      `SELECT role, status FROM organization_human_memberships WHERE org_id = ? AND user_id = ? LIMIT 1`,
    )
      .bind(orgId, principal.actorId)
      .first<{ role: string; status: string }>(),
    c.env.ORGANIZATION.getByName(`org:${orgId}`).describeActor({
      orgId,
      actorType: "human",
      actorId: principal.actorId,
    }),
  ]);

  if (!orgRow) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  const isPrimaryOwner = orgRow.created_by_user_id === principal.actorId;
  const memberRoleAllowed =
    memberRow !== null
      ? memberRow.status === "active" && (memberRow.role === "owner" || memberRow.role === "admin")
      : isPrimaryOwner ||
        (described.decision === "ALLOW" &&
          (described.roles[0] === "owner" || described.roles[0] === "admin"));
  const isActiveAdmin = isPrimaryOwner
    ? memberRow === null || memberRow.status === "active"
    : memberRoleAllowed;

  if (!isActiveAdmin) {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Active organization owner or admin role is required.",
      ),
    };
  }

  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
    if (!w7Role.active || (w7Role.role !== "owner" && w7Role.role !== "admin")) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "W7 owner or admin role is required."),
      };
    }
  }

  return { ok: true, orgId, userId: principal.actorId };
}

interface WatchdogActor {
  orgId: string;
  roomId: string;
  actorType: "human" | "employee";
  actorId: string;
  roomRole: "owner" | "approver" | "member" | "agent_readonly";
  isOrgAdmin: boolean;
}

async function requireWatchdogRoomAccess(
  c: Ctx,
  mode: "read" | "scan",
): Promise<{ ok: true; actor: WatchdogActor } | { ok: false; response: Response }> {
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  const scope = mode === "read" ? "room.read" : "room.message.send";
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    scope,
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorType || !principal.actorId) {
    if (principal.reason === "TENANT_BOUNDARY") {
      return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
    }
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: jsonErr(c, 403, "CSRF_INVALID", "Valid CSRF double-submit token is required."),
      };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: jsonErr(c, 401, principal.reason, "Authentication failed."),
      };
    }
    return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
  }

  if (mode === "scan" && principal.actorType !== "human") {
    return {
      ok: false,
      response: jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Watchdog scans require a human room owner/approver or org owner/admin.",
      ),
    };
  }

  const row = await c.env.DB.prepare(
    `SELECT o.created_by_user_id AS owner, rr.role AS room_role,
       EXISTS(
         SELECT 1 FROM room_memberships m
         WHERE m.org_id = r.org_id AND m.room_id = r.id AND m.employee_id = ? AND m.status = 'active'
       ) AS joined,
       (SELECT h.role FROM organization_human_memberships h
        WHERE h.org_id = r.org_id AND h.user_id = ? AND h.status = 'active' LIMIT 1) AS org_role,
       (SELECT h.status FROM organization_human_memberships h
        WHERE h.org_id = r.org_id AND h.user_id = ? LIMIT 1) AS membership_status
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     LEFT JOIN room_roles rr ON rr.org_id = r.org_id AND rr.room_id = r.id AND rr.actor_type = ? AND rr.actor_id = ?
     WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'
     LIMIT 1`,
  )
    .bind(
      principal.actorId,
      principal.actorId,
      principal.actorId,
      principal.actorType,
      principal.actorId,
      orgId,
      roomId,
    )
    .first<{
      owner: string;
      room_role: WatchdogActor["roomRole"] | null;
      joined: number;
      org_role: string | null;
      membership_status: string | null;
    }>();

  if (!row) {
    return { ok: false, response: jsonErr(c, 404, "NOT_FOUND", "Room was not found.") };
  }

  if (principal.actorType === "employee") {
    if (!row.joined) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room."),
      };
    }
    const perm = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "employee",
      actorId: principal.actorId,
      action: scope,
      resourceType: "room",
      resourceId: roomId,
    });
    if (perm.decision !== "ALLOW") {
      return { ok: false, response: jsonErr(c, 403, "FORBIDDEN", "Permission denied.") };
    }
    return {
      ok: true,
      actor: {
        orgId,
        roomId,
        actorType: "employee",
        actorId: principal.actorId,
        roomRole: row.room_role ?? "member",
        isOrgAdmin: false,
      },
    };
  }

  const isPrimaryOwner =
    principal.actorId === row.owner &&
    (row.membership_status === null || row.membership_status === "active");
  const isOrgAdmin = isPrimaryOwner || row.org_role === "owner" || row.org_role === "admin";
  const activeHumanMember = row.org_role !== null;
  const effectiveRoomRole: WatchdogActor["roomRole"] = isPrimaryOwner
    ? "owner"
    : row.org_role === "owner"
      ? "owner"
      : (row.room_role ?? "member");

  if (mode === "read") {
    if (!isOrgAdmin && !(activeHumanMember && row.room_role)) {
      return {
        ok: false,
        response: jsonErr(c, 403, "FORBIDDEN", "Actor does not have access to this room."),
      };
    }
  } else {
    if (await isOrgAbuseLocked(c.env.DB, orgId)) {
      return {
        ok: false,
        response: jsonErr(c, 403, "ORG_ABUSE_LOCKED", "Organization billing is locked for abuse."),
      };
    }
    const allowedToScan =
      isOrgAdmin ||
      (activeHumanMember && (effectiveRoomRole === "owner" || effectiveRoomRole === "approver"));
    if (!allowedToScan) {
      return {
        ok: false,
        response: jsonErr(
          c,
          403,
          "FORBIDDEN",
          "Watchdog scan requires room owner/approver or org owner/admin role.",
        ),
      };
    }
  }

  const w7Room = await enforceW7RoomRbacIfEnabled(c.env, orgId, principal.actorId, roomId, scope);
  if (!w7Room.allow) {
    return {
      ok: false,
      response: jsonErr(c, 403, "FORBIDDEN", "W7 role policy forbids access to this room."),
    };
  }

  return {
    ok: true,
    actor: {
      orgId,
      roomId,
      actorType: "human",
      actorId: principal.actorId,
      roomRole: effectiveRoomRole,
      isOrgAdmin,
    },
  };
}

// ============================================================================
// Part 1 Helpers: Compliance Evidence Bundle Aggregation & Markdown Report
// ============================================================================

function serializeComplianceBundleRow(row: V10ComplianceBundleRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    framework: row.framework,
    window_days: row.window_days,
    window_start: row.window_start,
    window_end: row.window_end,
    merkle_checkpoint_id: row.merkle_checkpoint_id,
    merkle_root_sha256: row.merkle_root_sha256,
    abac_digest_sha256: row.abac_digest_sha256,
    bundle_jcs_sha256: row.bundle_jcs_sha256,
    ed25519_pub_b64: row.ed25519_pub_b64,
    bundle_sig_b64: row.bundle_sig_b64,
    r2_worm_key: row.r2_worm_key,
    created_by: row.created_by,
    created_at: row.created_at,
  };
}

function selectHighSeverityAuditIndices(rows: ReadonlyArray<AuditLogOcsfInput>): number[] {
  const priorityIndices: number[] = [];
  const fallbackIndices: number[] = [];

  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const isHigh =
      HIGH_SEVERITY_AUDIT_CATEGORIES.has(row.category) ||
      FIREWALL_TAINT_DRIFT_ACTION_RE.test(row.action) ||
      row.action.toLowerCase().includes("kms.") ||
      row.action.toLowerCase().includes("watchdog.");
    if (isHigh) {
      priorityIndices.push(i);
    } else {
      fallbackIndices.push(i);
    }
  }

  const chosen = [...priorityIndices, ...fallbackIndices].slice(0, MAX_HIGH_SEVERITY_PROOFS);
  chosen.sort((a, b) => a - b);
  return chosen;
}

function renderComplianceMarkdownReport(input: {
  bundleId: string;
  orgId: string;
  framework: ComplianceFramework;
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  createdAt: string;
  bundleJcsSha256: string;
  merkleRootSha256: string;
  abacDigestSha256: string;
  ed25519PubB64: string;
  r2WormKey: string | null;
  sections: {
    audit_merkle_transparency: {
      chain_valid: boolean;
      audit_event_count: number;
      tree_size: number;
      inclusion_proofs_count: number;
      merkle_checkpoint_id: string | null;
    };
    abac_and_capability_sandboxes: {
      policies_total: number;
      policies_enforced: number;
      sandboxes_total: number;
      shadow_logs_in_window: number;
    };
    kms_v2_dek_lifecycle: {
      active_dek_version: number | null;
      total_deks: number;
      active_count: number;
      retiring_count: number;
      shredded_count: number;
      org_shredded: boolean;
    };
    hardware_human_oversight: {
      require_for_merge: boolean;
      require_for_risky_approval: boolean;
      active_passkeys_count: number;
      redeemed_stepup_receipts_total: number;
    };
    zero_trust_firewall_taint_dlp: {
      tool_pins_active: number;
      tool_pins_drift_blocked: number;
      taint_marks_active: number;
      egress_policies_total: number;
      replays_published: number;
      dlp_scrubbed_invariant_holds: boolean;
    };
    rubric_eval_gate_accuracy: {
      suites_total: number;
      enforce_gate_coverage_pct: number;
      runs_in_window: number;
      pass_rate_pct: number | null;
      mean_score: number | null;
    };
  };
  frameworkControls: Array<{
    framework: string;
    control_id: string;
    title: string;
    status: "pass" | "attention";
    evidence_section: string;
  }>;
}): string {
  const lines: string[] = [
    `# Kumiro Cryptographic Compliance Evidence Report`,
    ``,
    `- **Bundle ID:** \`${input.bundleId}\``,
    `- **Organization:** \`${input.orgId}\``,
    `- **Framework Scope:** \`${input.framework}\``,
    `- **Window:** ${input.windowDays} days (\`${input.windowStart}\` to \`${input.windowEnd}\`)`,
    `- **Generated At:** \`${input.createdAt}\``,
    `- **JCS Bundle SHA-256:** \`${input.bundleJcsSha256}\``,
    `- **RFC 9162 Merkle Root:** \`${input.merkleRootSha256}\``,
    `- **ABAC Policy Digest SHA-256:** \`${input.abacDigestSha256}\``,
    `- **Ed25519 Public Key (SPKI Base64):** \`${input.ed25519PubB64}\``,
    `- **R2 WORM Anchor Key:** ${input.r2WormKey ? `\`${input.r2WormKey}\`` : "_not configured_"}`,
    ``,
    `## Control Matrix`,
    ``,
    `| Framework | Control | Requirement | Status | Section |`,
    `| :--- | :--- | :--- | :--- | :--- |`,
    ...input.frameworkControls.map(
      (ctrl) =>
        `| ${ctrl.framework} | \`${ctrl.control_id}\` | ${ctrl.title} | **${ctrl.status.toUpperCase()}** | \`${ctrl.evidence_section}\` |`,
    ),
    ``,
    `## 1. Audit Chain & RFC 9162 Merkle Transparency (SOC2 CC7.2, EU AI Act Art. 12)`,
    `- Hash-chain integrity valid: **${input.sections.audit_merkle_transparency.chain_valid ? "YES" : "NO"}**`,
    `- Verified audit events: **${input.sections.audit_merkle_transparency.audit_event_count}**`,
    `- Merkle tree size: **${input.sections.audit_merkle_transparency.tree_size}**`,
    `- Embedded RFC 9162 inclusion proofs: **${input.sections.audit_merkle_transparency.inclusion_proofs_count}**`,
    `- Latest STH checkpoint: ${input.sections.audit_merkle_transparency.merkle_checkpoint_id ? `\`${input.sections.audit_merkle_transparency.merkle_checkpoint_id}\`` : "_live-computed_"}`,
    ``,
    `## 2. 4-Tier ABAC & Capability Sandbox Posture (SOC2 CC6.1, ISO-42001 A.6.2.6)`,
    `- ABAC policies: **${input.sections.abac_and_capability_sandboxes.policies_total}** (enforced: **${input.sections.abac_and_capability_sandboxes.policies_enforced}**)`,
    `- Agent capability sandboxes: **${input.sections.abac_and_capability_sandboxes.sandboxes_total}**`,
    `- Shadow logs in window: **${input.sections.abac_and_capability_sandboxes.shadow_logs_in_window}**`,
    ``,
    `## 3. 2-Tier KMS v2 DEK Lifecycle (SOC2 CC6.7, ISO-42001 A.8.4)`,
    `- Active DEK version: **${input.sections.kms_v2_dek_lifecycle.active_dek_version ?? "none"}**`,
    `- Key versions (metadata only, zero wrapped key material): total **${input.sections.kms_v2_dek_lifecycle.total_deks}**, active **${input.sections.kms_v2_dek_lifecycle.active_count}**, retiring **${input.sections.kms_v2_dek_lifecycle.retiring_count}**, shredded **${input.sections.kms_v2_dek_lifecycle.shredded_count}**`,
    `- Org crypto-shredded: **${input.sections.kms_v2_dek_lifecycle.org_shredded ? "YES" : "NO"}**`,
    ``,
    `## 4. Hardware-Backed Human Oversight (EU AI Act Art. 14, SOC2 CC6.2)`,
    `- Passkey step-up required for merge: **${input.sections.hardware_human_oversight.require_for_merge ? "YES" : "NO"}**`,
    `- Passkey step-up required for risky approval: **${input.sections.hardware_human_oversight.require_for_risky_approval ? "YES" : "NO"}**`,
    `- Active FIDO2 passkeys: **${input.sections.hardware_human_oversight.active_passkeys_count}**`,
    `- Redeemed hardware step-up receipts: **${input.sections.hardware_human_oversight.redeemed_stepup_receipts_total}**`,
    ``,
    `## 5. Zero-Trust Firewall, Taint & DLP Posture (EU AI Act Art. 15, SOC2 CC6.8)`,
    `- MCP tool schema pins: active **${input.sections.zero_trust_firewall_taint_dlp.tool_pins_active}**, drift blocked **${input.sections.zero_trust_firewall_taint_dlp.tool_pins_drift_blocked}**`,
    `- Active context taint marks: **${input.sections.zero_trust_firewall_taint_dlp.taint_marks_active}**`,
    `- Per-agent egress policies: **${input.sections.zero_trust_firewall_taint_dlp.egress_policies_total}**`,
    `- Public room replays published: **${input.sections.zero_trust_firewall_taint_dlp.replays_published}** (DLP scrubbed invariant holds: **${input.sections.zero_trust_firewall_taint_dlp.dlp_scrubbed_invariant_holds ? "YES" : "NO"}**)`,
    ``,
    `## 6. Rubric Eval Gate Accuracy (EU AI Act Art. 15, ISO-42001 A.9.3)`,
    `- Rubric eval suites: **${input.sections.rubric_eval_gate_accuracy.suites_total}** (gate enforcement coverage: **${input.sections.rubric_eval_gate_accuracy.enforce_gate_coverage_pct}%**)`,
    `- Eval runs in window: **${input.sections.rubric_eval_gate_accuracy.runs_in_window}**`,
    `- Pass rate: **${input.sections.rubric_eval_gate_accuracy.pass_rate_pct !== null ? `${input.sections.rubric_eval_gate_accuracy.pass_rate_pct}%` : "N/A"}**`,
    `- Mean score: **${input.sections.rubric_eval_gate_accuracy.mean_score !== null ? input.sections.rubric_eval_gate_accuracy.mean_score : "N/A"}**`,
    ``,
  ];
  return lines.join("\n");
}

// ============================================================================
// Part 2 Helpers: SIEM Sinks Serialization & Egress Delivery
// ============================================================================

function isAllowedSiemAuthHeaderName(headerName: string): boolean {
  if (!HEADER_NAME_RE.test(headerName)) {
    return false;
  }
  const lower = headerName.toLowerCase();
  if (RESERVED_SIEM_AUTH_HEADERS.has(lower)) {
    return false;
  }
  if (lower.startsWith("x-kumiro-") || lower.startsWith("cf-")) {
    return false;
  }
  return true;
}

function validateTenantR2Prefix(
  rawPrefix: string,
  orgId: string,
): { ok: true; prefix: string } | { ok: false; status: 400 | 403; code: string; message: string } {
  const normalized = rawPrefix.trim().replace(/\/+$/, "");
  if (
    !normalized ||
    normalized.includes("..") ||
    normalized.includes("//") ||
    !SAFE_R2_PREFIX_RE.test(normalized)
  ) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_INPUT",
      message: "Invalid r2_prefix.",
    };
  }
  const tenantRoot = `siem-ocsf/${orgId}`;
  if (normalized !== tenantRoot && !normalized.startsWith(`${tenantRoot}/`)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: `r2_prefix must equal ${tenantRoot} or start with ${tenantRoot}/.`,
    };
  }
  return { ok: true, prefix: normalized };
}

function serializeSiemSinkRow(row: V10SiemSinkRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    provider: row.provider,
    endpoint_url: row.endpoint_url,
    r2_prefix: row.r2_prefix,
    auth_header_name: row.auth_header_name,
    has_auth_secret: Boolean(row.auth_secret_enc),
    has_signing_secret: Boolean(row.signing_secret_enc),
    min_severity_id: row.min_severity_id,
    cursor_seq: row.cursor_seq,
    consecutive_failures: row.consecutive_failures,
    status: row.status,
    last_delivered_at: row.last_delivered_at,
    last_error_code: row.last_error_code,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function runtimeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

async function fetchWithAbortTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function recordScrubbedSiemDeadLetter(
  db: D1Database,
  input: {
    orgId: string;
    sinkId: string;
    provider: SiemProvider;
    fromSeq: number;
    toSeq: number;
    eventsCount: number;
    attempts: number;
    httpStatus: number | null;
    errorCode: string;
    sinkStatus: SiemSinkStatus;
    createdAt: string;
  },
): Promise<void> {
  try {
    const dlqId = `dlq_${randomHex(16)}`;
    const scrubbedPayload = JSON.stringify({
      sink_id: input.sinkId,
      provider: input.provider,
      ocsf_version: "1.1.0",
      cursor_range: `${input.fromSeq}-${input.toSeq}`,
      events_count: input.eventsCount,
      sink_status: input.sinkStatus,
    });
    await db
      .prepare(
        `INSERT INTO push_delivery_dead_letters (
           id, org_id, job_kind, target_id, event_id, event_type,
           attempts, last_http_status, last_error, payload_json, created_at
         ) VALUES (?, ?, 'org_webhook', ?, ?, 'siem.ocsf.flush_failed', ?, ?, ?, ?, ?)`,
      )
      .bind(
        dlqId,
        input.orgId,
        input.sinkId,
        `siem_batch_${input.fromSeq}_${input.toSeq}`,
        input.attempts,
        input.httpStatus,
        input.errorCode,
        scrubbedPayload,
        input.createdAt,
      )
      .run();
  } catch {
    // Non-fatal if push_delivery_dead_letters table is absent in stripped schemas.
  }
}

function mapKmsErrorResponse(c: Ctx, err: unknown): Response | null {
  if (err instanceof KmsEnvelopeError) {
    const status =
      err.httpStatus === 400 ||
      err.httpStatus === 403 ||
      err.httpStatus === 404 ||
      err.httpStatus === 409 ||
      err.httpStatus === 410 ||
      err.httpStatus === 503
        ? err.httpStatus
        : 500;
    return jsonErr(c, status, err.code, err.message);
  }
  return null;
}

// ============================================================================
// Part 3 Helpers: Watchdog Lease Overlap & Incident Serialization
// ============================================================================

function parseGlobPrefix(pattern: string): { prefix: string; hasWildcard: boolean } {
  const idx = pattern.search(/[*?[]/);
  if (idx === -1) {
    return { prefix: pattern, hasWildcard: false };
  }
  return { prefix: pattern.slice(0, idx), hasWildcard: true };
}

function wildcardCanOverlapTarget(
  wildPattern: string,
  wildPrefix: string,
  target: string,
): boolean {
  if (wildPrefix.length === 0) {
    // Leading wildcard (e.g. "**/*.ts", "*.ts"): conservatively overlaps.
    return true;
  }
  if (!target.startsWith(wildPrefix)) {
    return false;
  }
  if (wildPrefix.endsWith("/")) {
    return true;
  }
  const rest = wildPattern.slice(wildPrefix.length);
  if (rest.includes("**") || rest.includes("/")) {
    return true;
  }
  const remainder = target.slice(wildPrefix.length);
  return !remainder.includes("/");
}

export function globsPotentiallyOverlap(
  pathsA: readonly string[],
  pathsB: readonly string[],
): boolean {
  for (const rawA of pathsA) {
    const a = rawA.trim().replace(/^\/+/, "");
    if (!a) continue;
    const parsedA = parseGlobPrefix(a);
    for (const rawB of pathsB) {
      const b = rawB.trim().replace(/^\/+/, "");
      if (!b) continue;
      if (a === b) return true;
      const parsedB = parseGlobPrefix(b);

      if (!parsedA.hasWildcard && !parsedB.hasWildcard) {
        // Neither glob has wildcards: exact match was already checked above.
        continue;
      }
      if (parsedA.hasWildcard && !parsedB.hasWildcard) {
        if (wildcardCanOverlapTarget(a, parsedA.prefix, b)) {
          return true;
        }
        continue;
      }
      if (!parsedA.hasWildcard && parsedB.hasWildcard) {
        if (wildcardCanOverlapTarget(b, parsedB.prefix, a)) {
          return true;
        }
        continue;
      }
      // Both patterns have wildcards.
      if (
        wildcardCanOverlapTarget(a, parsedA.prefix, parsedB.prefix) ||
        wildcardCanOverlapTarget(b, parsedB.prefix, parsedA.prefix)
      ) {
        return true;
      }
    }
  }
  return false;
}

function serializeWatchdogIncidentRow(row: V10WatchdogIncidentRow) {
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    incident_kind: row.incident_kind,
    target_id: row.target_id,
    previous_employee_id: row.previous_employee_id,
    reassigned_employee_id: row.reassigned_employee_id,
    revoked_tokens_count: row.revoked_tokens_count,
    escalation_approval_id: row.escalation_approval_id,
    resolution_action: row.resolution_action,
    details: safeParseJsonObject(row.details_json),
    details_json: row.details_json,
    receipt_sha256: row.receipt_sha256,
    created_at: row.created_at,
  };
}

// ============================================================================
// Route Registration
// ============================================================================

/**
 * Registers Wave H3-B routes (`V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED`):
 * 1. Cryptographic EU AI Act / SOC 2 Type II / ISO-42001 Compliance Evidence Bundles
 * 2. Real-Time OCSF v1.1 SIEM Audit Stream & Webhook Sinks
 * 3. Self-Healing Autonomous Watchdog & Chaos Resilience Simulator
 */
export function registerV10ComplianceSiemWatchdogRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED");
  app.use("/orgs/:orgId/compliance/evidence-bundles", flag);
  app.use("/orgs/:orgId/compliance/evidence-bundles/*", flag);
  app.use("/orgs/:orgId/enterprise/siem-sinks", flag);
  app.use("/orgs/:orgId/enterprise/siem-sinks/*", flag);
  app.use("/orgs/:orgId/rooms/:roomId/watchdog/*", flag);

  // --------------------------------------------------------------------------
  // 1. Cryptographic Compliance Evidence Bundle Exporter
  // --------------------------------------------------------------------------

  app.post("/orgs/:orgId/compliance/evidence-bundles", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const rateLimited = await bumped(
      c.env.DB,
      `v10:compliance-bundle:${auth.orgId}`,
      COMPLIANCE_BUNDLE_RPM,
      1,
    );
    if (rateLimited) {
      return jsonErr(
        c,
        429,
        "RATE_LIMITED",
        "Compliance evidence bundle generation is limited to 6 requests per minute per organization.",
      );
    }

    const bodyRes = await readJsonObjectBody(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.data;

    const rawFramework = body.framework === undefined ? "all" : body.framework;
    if (
      typeof rawFramework !== "string" ||
      !COMPLIANCE_FRAMEWORKS.has(rawFramework as ComplianceFramework)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "framework must be one of all, eu_ai_act, soc2_type2, iso_42001.",
      );
    }
    const framework = rawFramework as ComplianceFramework;

    const rawWindowDays = body.window_days === undefined ? 30 : body.window_days;
    if (
      typeof rawWindowDays !== "number" ||
      !Number.isSafeInteger(rawWindowDays) ||
      rawWindowDays < 1 ||
      rawWindowDays > 365
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "window_days must be an integer between 1 and 365.");
    }
    const windowDays = rawWindowDays;

    const rawFormat = body.format === undefined ? "both" : body.format;
    if (typeof rawFormat !== "string" || !COMPLIANCE_FORMATS.has(rawFormat as ComplianceFormat)) {
      return jsonErr(c, 400, "INVALID_INPUT", "format must be one of json, markdown, both.");
    }
    const format = rawFormat as ComplianceFormat;

    const complianceEnv = c.env as V10ComplianceEnv;
    let signer: { privateKey: CryptoKey; publicKeySpkiB64: string };
    try {
      signer = await resolveComplianceEd25519Signer(complianceEnv);
    } catch (err) {
      if (err instanceof ComplianceSigningKeyError) {
        return jsonErr(c, 503, err.code, err.message);
      }
      throw err;
    }

    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const windowEnd = createdAt;
    const windowStart = new Date(nowMs - windowDays * 86_400_000).toISOString();
    const auditChainKey = resolveAuditChainKey(c.env, false);

    // Parallel D1 queries across all 6 cryptographically grounded compliance domains.
    // Note: KMS query explicitly excludes wrapped_dek_b64 and wrap_iv_b64!
    const [
      chainVerify,
      latestCheckpoint,
      auditRowsRes,
      abacPoliciesRes,
      abacSandboxesRes,
      abacShadowRes,
      kmsDekMetaRes,
      stepupPolicyRow,
      passkeyCountRow,
      stepupReceiptsRes,
      toolPinsRes,
      taintMarksRes,
      egressPoliciesRes,
      publicReplaysRes,
      evalSuitesRes,
      evalRunsRes,
    ] = await Promise.all([
      verifyImmutableAuditChain(c.env.DB, auth.orgId, { auditChainKey }),
      c.env.DB.prepare(
        `SELECT id, tree_size, last_seq, root_hash_hex, ed25519_pub_b64, sth_sig_b64, r2_worm_key, created_at
         FROM v9_audit_merkle_checkpoints
         WHERE org_id = ?
         ORDER BY tree_size DESC, created_at DESC
         LIMIT 1`,
      )
        .bind(auth.orgId)
        .first<{
          id: string;
          tree_size: number;
          last_seq: number;
          root_hash_hex: string;
          ed25519_pub_b64: string;
          sth_sig_b64: string;
          r2_worm_key: string | null;
          created_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
                category, action, target_type, target_id, metadata_json, ip_hash, created_at
         FROM org_immutable_audit_logs
         WHERE org_id = ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
        .bind(auth.orgId, MAX_MERKLE_AUDIT_ROWS)
        .all<AuditLogOcsfInput>(),
      c.env.DB.prepare(
        `SELECT id, scope_tier, department_id, room_id, employee_id, name,
                effect, enforcement_mode, actions_json, conditions_json, priority, updated_at
         FROM v9_abac_policies
         WHERE org_id = ?
         ORDER BY scope_tier ASC, priority ASC, id ASC`,
      )
        .bind(auth.orgId)
        .all<{
          id: string;
          scope_tier: string;
          department_id: string | null;
          room_id: string | null;
          employee_id: string | null;
          name: string;
          effect: string;
          enforcement_mode: string;
          actions_json: string;
          conditions_json: string;
          priority: number;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, employee_id, department_id, max_data_classification,
                allowed_mcp_tools_json, allowed_repo_path_globs_json, egress_domain_allowlist_json,
                can_delegate_to_agents, max_spend_microcents_per_turn, enforcement_mode, updated_at
         FROM v9_agent_capability_sandboxes
         WHERE org_id = ?
         ORDER BY employee_id ASC, id ASC`,
      )
        .bind(auth.orgId)
        .all<{
          id: string;
          employee_id: string;
          department_id: string | null;
          max_data_classification: string;
          allowed_mcp_tools_json: string;
          allowed_repo_path_globs_json: string;
          egress_domain_allowlist_json: string;
          can_delegate_to_agents: number;
          max_spend_microcents_per_turn: number;
          enforcement_mode: string;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT would_decision, COUNT(*) AS n
         FROM v9_abac_shadow_logs
         WHERE org_id = ? AND created_at >= ?
         GROUP BY would_decision`,
      )
        .bind(auth.orgId, windowStart)
        .all<{ would_decision: string; n: number }>(),
      c.env.DB.prepare(
        `SELECT id, dek_version, kek_id, status, rotate_due_at, shredded_at, shred_receipt_sha256, created_at
         FROM v9_org_kms_deks
         WHERE org_id = ?
         ORDER BY dek_version DESC`,
      )
        .bind(auth.orgId)
        .all<{
          id: string;
          dek_version: number;
          kek_id: string;
          status: string;
          rotate_due_at: string;
          shredded_at: string | null;
          shred_receipt_sha256: string | null;
          created_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT require_for_merge, require_for_risky_approval, require_for_critical_spend_cents, rp_id, updated_at
         FROM v9_webauthn_stepup_policies
         WHERE org_id = ?
         LIMIT 1`,
      )
        .bind(auth.orgId)
        .first<{
          require_for_merge: number;
          require_for_risky_approval: number;
          require_for_critical_spend_cents: number;
          rp_id: string | null;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS n
         FROM v9_webauthn_credentials
         WHERE org_id = ? AND status = 'active'`,
      )
        .bind(auth.orgId)
        .first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS total_redeemed,
                SUM(CASE WHEN redeemed_at >= ? THEN 1 ELSE 0 END) AS window_redeemed
         FROM v9_webauthn_stepup_receipts
         WHERE org_id = ? AND status = 'redeemed'`,
      )
        .bind(windowStart, auth.orgId)
        .first<{ total_redeemed: number; window_redeemed: number | null }>(),
      c.env.DB.prepare(
        `SELECT status, COUNT(*) AS n
         FROM v9_mcp_tool_pins
         WHERE org_id = ?
         GROUP BY status`,
      )
        .bind(auth.orgId)
        .all<{ status: string; n: number }>(),
      c.env.DB.prepare(
        `SELECT status, severity, COUNT(*) AS n
         FROM v9_context_taint_marks
         WHERE org_id = ?
         GROUP BY status, severity`,
      )
        .bind(auth.orgId)
        .all<{ status: string; severity: string; n: number }>(),
      c.env.DB.prepare(
        `SELECT mode, require_ip_pinning, COUNT(*) AS n
         FROM v9_agent_egress_policies
         WHERE org_id = ?
         GROUP BY mode, require_ip_pinning`,
      )
        .bind(auth.orgId)
        .all<{ mode: string; require_ip_pinning: number; n: number }>(),
      c.env.DB.prepare(
        `SELECT status, dlp_scrubbed, COUNT(*) AS n
         FROM v9_public_room_replays
         WHERE org_id = ?
         GROUP BY status, dlp_scrubbed`,
      )
        .bind(auth.orgId)
        .all<{ status: string; dlp_scrubbed: number; n: number }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS total_suites,
                SUM(CASE WHEN enforce_gate = 1 THEN 1 ELSE 0 END) AS enforced_suites
         FROM v9_rubric_eval_suites
         WHERE org_id = ?`,
      )
        .bind(auth.orgId)
        .first<{ total_suites: number; enforced_suites: number | null }>(),
      c.env.DB.prepare(
        `SELECT COUNT(*) AS total_runs,
                SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) AS passed_runs,
                AVG(score) AS mean_score
         FROM v9_rubric_eval_runs
         WHERE org_id = ? AND evaluated_at >= ?`,
      )
        .bind(auth.orgId, windowStart)
        .first<{ total_runs: number; passed_runs: number | null; mean_score: number | null }>(),
    ]);

    // Section 1: Audit Chain & RFC 9162 Merkle Transparency
    const auditRows = auditRowsRes.results ?? [];
    const leafHashesHex = await Promise.all(
      auditRows.map((row) => computeMerkleLeafHashHex(row.seq, row.entry_hash)),
    );
    const liveTreeSize = auditRows.length;
    const liveRootHashHex = await computeMerkleTreeHeadHex(leafHashesHex);

    let merkleCheckpointId: string | null = null;
    let merkleRootSha256 = liveRootHashHex.toLowerCase();
    let proofTreeSize = liveTreeSize;
    let proofSourceRows = auditRows;
    let proofSourceLeaves = leafHashesHex;

    if (
      latestCheckpoint &&
      latestCheckpoint.tree_size === liveTreeSize &&
      sameConstantTimeString(latestCheckpoint.root_hash_hex.toLowerCase(), merkleRootSha256)
    ) {
      merkleCheckpointId = latestCheckpoint.id;
      merkleRootSha256 = latestCheckpoint.root_hash_hex.toLowerCase();
      proofTreeSize = latestCheckpoint.tree_size;
      proofSourceRows = auditRows;
      proofSourceLeaves = leafHashesHex;
    }

    const highSeverityIndices =
      proofTreeSize > 0 ? selectHighSeverityAuditIndices(proofSourceRows) : [];
    const inclusionProofs: MerkleInclusionProofRecord[] = [];
    for (const leafIndex of highSeverityIndices) {
      const targetRow = proofSourceRows[leafIndex]!;
      const auditPath = await computeMerkleInclusionProof(proofSourceLeaves, leafIndex);
      inclusionProofs.push({
        seq: targetRow.seq,
        id: targetRow.id,
        category: targetRow.category,
        action: targetRow.action,
        created_at: targetRow.created_at,
        entry_hash: targetRow.entry_hash,
        leaf_index: leafIndex,
        leaf_hash_hex: proofSourceLeaves[leafIndex]!,
        tree_size: proofTreeSize,
        root_hash_hex: merkleRootSha256,
        audit_path: auditPath,
      });
    }

    // Section 2: 4-Tier ABAC & Capability Sandbox Posture
    const abacPolicies = abacPoliciesRes.results ?? [];
    const abacSandboxes = abacSandboxesRes.results ?? [];
    const abacCanonical = canonicalizeJcs({
      policies: abacPolicies,
      sandboxes: abacSandboxes,
    });
    const abacDigestSha256 = await sha256Hex(abacCanonical);

    let policiesEnforced = 0;
    let policiesShadow = 0;
    let policiesDisabled = 0;
    const policiesByTier: Record<string, number> = { org: 0, department: 0, room: 0, agent: 0 };
    for (const p of abacPolicies) {
      if (p.enforcement_mode === "ENFORCE") policiesEnforced += 1;
      else if (p.enforcement_mode === "SHADOW_ENFORCE") policiesShadow += 1;
      else policiesDisabled += 1;
      policiesByTier[p.scope_tier] = (policiesByTier[p.scope_tier] ?? 0) + 1;
    }
    const sandboxesEnforced = abacSandboxes.filter((s) => s.enforcement_mode === "ENFORCE").length;
    let shadowForbidCount = 0;
    let shadowEscalateCount = 0;
    for (const s of abacShadowRes.results ?? []) {
      if (s.would_decision === "FORBID") shadowForbidCount += Number(s.n);
      else if (s.would_decision === "ESCALATE_HITL") shadowEscalateCount += Number(s.n);
    }
    const shadowLogsInWindow = shadowForbidCount + shadowEscalateCount;

    // Section 3: 2-Tier KMS v2 DEK Lifecycle (STRICTLY metadata only!)
    const kmsDekRows = (kmsDekMetaRes.results ?? []).map((dek) => ({
      id: dek.id,
      dek_version: dek.dek_version,
      kek_id: dek.kek_id,
      status: dek.status,
      rotate_due_at: dek.rotate_due_at,
      shredded_at: dek.shredded_at,
      shred_receipt_sha256: dek.shred_receipt_sha256,
      created_at: dek.created_at,
    }));
    const activeDeks = kmsDekRows.filter((d) => d.status === "active");
    const retiringDeks = kmsDekRows.filter((d) => d.status === "retiring");
    const shreddedDeks = kmsDekRows.filter((d) => d.status === "shredded");
    const activeDekVersion = activeDeks[0]?.dek_version ?? null;
    const orgShredded =
      shreddedDeks.length > 0 && activeDeks.length === 0 && retiringDeks.length === 0;

    // Section 4: Hardware-Backed Human Oversight
    const activePasskeysCount = Number(passkeyCountRow?.n ?? 0);
    const redeemedReceiptsTotal = Number(stepupReceiptsRes?.total_redeemed ?? 0);
    const redeemedReceiptsInWindow = Number(stepupReceiptsRes?.window_redeemed ?? 0);
    const requireForMerge = Boolean(stepupPolicyRow?.require_for_merge === 1);
    const requireForRiskyApproval = Boolean(stepupPolicyRow?.require_for_risky_approval === 1);

    // Section 5: Zero-Trust Firewall, Taint & DLP Posture
    let toolPinsActive = 0;
    let toolPinsDriftBlocked = 0;
    let toolPinsRevoked = 0;
    for (const r of toolPinsRes.results ?? []) {
      if (r.status === "active") toolPinsActive += Number(r.n);
      else if (r.status === "drift_blocked") toolPinsDriftBlocked += Number(r.n);
      else if (r.status === "revoked") toolPinsRevoked += Number(r.n);
    }
    let taintActive = 0;
    let taintHighRiskActive = 0;
    let taintClearedByHitl = 0;
    let taintExpired = 0;
    for (const r of taintMarksRes.results ?? []) {
      const cnt = Number(r.n);
      if (r.status === "active") {
        taintActive += cnt;
        if (r.severity === "high_risk") taintHighRiskActive += cnt;
      } else if (r.status === "cleared_by_hitl") {
        taintClearedByHitl += cnt;
      } else if (r.status === "expired") {
        taintExpired += cnt;
      }
    }
    let egressTotal = 0;
    let egressAllowlist = 0;
    let egressDenyAll = 0;
    let egressIpPinningEnforced = 0;
    for (const r of egressPoliciesRes.results ?? []) {
      const cnt = Number(r.n);
      egressTotal += cnt;
      if (r.mode === "allowlist") egressAllowlist += cnt;
      else if (r.mode === "deny_all") egressDenyAll += cnt;
      if (r.require_ip_pinning === 1) egressIpPinningEnforced += cnt;
    }
    let replaysPublished = 0;
    let replaysRevoked = 0;
    let replaysDlpScrubbed = 0;
    let replaysDlpUnscrubbed = 0;
    for (const r of publicReplaysRes.results ?? []) {
      const cnt = Number(r.n);
      if (r.status === "published") replaysPublished += cnt;
      else if (r.status === "revoked") replaysRevoked += cnt;
      if (r.dlp_scrubbed === 1) replaysDlpScrubbed += cnt;
      else replaysDlpUnscrubbed += cnt;
    }
    const dlpScrubbedInvariantHolds = replaysDlpUnscrubbed === 0;

    // Section 6: Rubric Eval Gate Accuracy
    const suitesTotal = Number(evalSuitesRes?.total_suites ?? 0);
    const enforcedSuites = Number(evalSuitesRes?.enforced_suites ?? 0);
    const enforceGateCoveragePct =
      suitesTotal > 0 ? Math.round((enforcedSuites / suitesTotal) * 10000) / 100 : 100;
    const totalEvalRuns = Number(evalRunsRes?.total_runs ?? 0);
    const passedEvalRuns = Number(evalRunsRes?.passed_runs ?? 0);
    const failedEvalRuns = totalEvalRuns - passedEvalRuns;
    const passRatePct =
      totalEvalRuns > 0 ? Math.round((passedEvalRuns / totalEvalRuns) * 10000) / 100 : null;
    const meanScore =
      totalEvalRuns > 0 && evalRunsRes?.mean_score !== null && evalRunsRes?.mean_score !== undefined
        ? Math.round(Number(evalRunsRes.mean_score) * 100) / 100
        : null;

    const allControls: Array<{
      framework: "eu_ai_act" | "soc2_type2" | "iso_42001";
      control_id: string;
      title: string;
      status: "pass" | "attention";
      evidence_section: string;
    }> = [
      {
        framework: "soc2_type2",
        control_id: "SOC2 CC7.2",
        title: "Immutable Audit Hash-Chain & RFC 9162 Merkle Transparency",
        status: chainVerify.valid ? "pass" : "attention",
        evidence_section: "audit_merkle_transparency",
      },
      {
        framework: "eu_ai_act",
        control_id: "EU AI Act Art. 12",
        title: "Automatic Record-Keeping & Tamper-Evident Audit Logging",
        status: chainVerify.valid ? "pass" : "attention",
        evidence_section: "audit_merkle_transparency",
      },
      {
        framework: "soc2_type2",
        control_id: "SOC2 CC6.1",
        title: "4-Tier ABAC Policy & Capability Sandbox Logical Access",
        status: "pass",
        evidence_section: "abac_and_capability_sandboxes",
      },
      {
        framework: "iso_42001",
        control_id: "ISO-42001 A.6.2.6",
        title: "AI Agent Operational Constraints & Capability Boundaries",
        status: "pass",
        evidence_section: "abac_and_capability_sandboxes",
      },
      {
        framework: "soc2_type2",
        control_id: "SOC2 CC6.7",
        title: "2-Tier KMS Envelope Encryption & DEK Rotation Lifecycle",
        status: orgShredded ? "attention" : "pass",
        evidence_section: "kms_v2_dek_lifecycle",
      },
      {
        framework: "iso_42001",
        control_id: "ISO-42001 A.8.4",
        title: "Cryptographic Data Protection & Crypto-Shredding Governance",
        status: "pass",
        evidence_section: "kms_v2_dek_lifecycle",
      },
      {
        framework: "eu_ai_act",
        control_id: "EU AI Act Art. 14",
        title: "Hardware-Backed Human Oversight (WebAuthn Passkey Step-Up)",
        status:
          requireForMerge || requireForRiskyApproval || activePasskeysCount > 0
            ? "pass"
            : "attention",
        evidence_section: "hardware_human_oversight",
      },
      {
        framework: "soc2_type2",
        control_id: "SOC2 CC6.2",
        title: "Strong Operator Authentication & Step-Up Authorization",
        status: activePasskeysCount > 0 || requireForRiskyApproval ? "pass" : "attention",
        evidence_section: "hardware_human_oversight",
      },
      {
        framework: "eu_ai_act",
        control_id: "EU AI Act Art. 15",
        title: "Zero-Trust Firewall, Tool Pinning, Taint Isolation & DLP",
        status: dlpScrubbedInvariantHolds && toolPinsDriftBlocked === 0 ? "pass" : "attention",
        evidence_section: "zero_trust_firewall_taint_dlp",
      },
      {
        framework: "soc2_type2",
        control_id: "SOC2 CC6.8",
        title: "Malicious Tool Drift & Egress Protection Controls",
        status: dlpScrubbedInvariantHolds ? "pass" : "attention",
        evidence_section: "zero_trust_firewall_taint_dlp",
      },
      {
        framework: "iso_42001",
        control_id: "ISO-42001 A.9.3",
        title: "Automated Rubric Evaluation Gate & Accuracy Monitoring",
        status: passRatePct === null || passRatePct >= 80 ? "pass" : "attention",
        evidence_section: "rubric_eval_gate_accuracy",
      },
    ];

    const frameworkControls =
      framework === "all"
        ? allControls
        : allControls.filter((ctrl) => ctrl.framework === framework);

    const bundleId = `ceb_${randomHex(16)}`;
    const payloadJson: Record<string, unknown> = {
      schema_version: "kumiro.compliance_evidence_bundle.v1",
      bundle_id: bundleId,
      org_id: auth.orgId,
      framework,
      requested_format: format,
      window_days: windowDays,
      window_start: windowStart,
      window_end: windowEnd,
      generated_at: createdAt,
      generated_by: auth.userId,
      merkle_checkpoint_id: merkleCheckpointId,
      merkle_root_sha256: merkleRootSha256,
      abac_digest_sha256: abacDigestSha256,
      sections: {
        audit_merkle_transparency: {
          controls: ["SOC2 CC7.2", "EU AI Act Art. 12"],
          chain_valid: chainVerify.valid,
          broken_seq: chainVerify.broken_seq,
          audit_event_count: chainVerify.count,
          tree_size: proofTreeSize,
          merkle_checkpoint_id: merkleCheckpointId,
          merkle_root_sha256: merkleRootSha256,
          latest_checkpoint: latestCheckpoint
            ? {
                id: latestCheckpoint.id,
                tree_size: latestCheckpoint.tree_size,
                last_seq: latestCheckpoint.last_seq,
                root_hash_hex: latestCheckpoint.root_hash_hex,
                r2_worm_key: latestCheckpoint.r2_worm_key,
                created_at: latestCheckpoint.created_at,
              }
            : null,
          inclusion_proofs: inclusionProofs,
        },
        abac_and_capability_sandboxes: {
          controls: ["SOC2 CC6.1", "ISO-42001 A.6.2.6"],
          abac_digest_sha256: abacDigestSha256,
          policies_total: abacPolicies.length,
          policies_enforced: policiesEnforced,
          policies_shadow: policiesShadow,
          policies_disabled: policiesDisabled,
          policies_by_tier: policiesByTier,
          sandboxes_total: abacSandboxes.length,
          sandboxes_enforced: sandboxesEnforced,
          shadow_logs_in_window: shadowLogsInWindow,
          shadow_forbid_count: shadowForbidCount,
          shadow_escalate_count: shadowEscalateCount,
        },
        kms_v2_dek_lifecycle: {
          controls: ["SOC2 CC6.7", "ISO-42001 A.8.4"],
          active_dek_version: activeDekVersion,
          total_deks: kmsDekRows.length,
          active_count: activeDeks.length,
          retiring_count: retiringDeks.length,
          shredded_count: shreddedDeks.length,
          org_shredded: orgShredded,
          deks: kmsDekRows,
        },
        hardware_human_oversight: {
          controls: ["EU AI Act Art. 14", "SOC2 CC6.2"],
          policy: {
            configured: stepupPolicyRow !== null,
            require_for_merge: requireForMerge,
            require_for_risky_approval: requireForRiskyApproval,
            require_for_critical_spend_cents:
              stepupPolicyRow?.require_for_critical_spend_cents ?? 5000,
            rp_id: stepupPolicyRow?.rp_id ?? null,
            updated_at: stepupPolicyRow?.updated_at ?? null,
          },
          active_passkeys_count: activePasskeysCount,
          redeemed_stepup_receipts_total: redeemedReceiptsTotal,
          redeemed_stepup_receipts_in_window: redeemedReceiptsInWindow,
        },
        zero_trust_firewall_taint_dlp: {
          controls: ["EU AI Act Art. 15", "SOC2 CC6.8"],
          mcp_tool_pins: {
            active: toolPinsActive,
            drift_blocked: toolPinsDriftBlocked,
            revoked: toolPinsRevoked,
          },
          context_taint_marks: {
            active: taintActive,
            high_risk_active: taintHighRiskActive,
            cleared_by_hitl: taintClearedByHitl,
            expired: taintExpired,
          },
          agent_egress_policies: {
            total: egressTotal,
            allowlist: egressAllowlist,
            deny_all: egressDenyAll,
            ip_pinning_enforced: egressIpPinningEnforced,
          },
          public_room_replays: {
            published: replaysPublished,
            revoked: replaysRevoked,
            dlp_scrubbed_count: replaysDlpScrubbed,
            dlp_unscrubbed_count: replaysDlpUnscrubbed,
            dlp_scrubbed_invariant_holds: dlpScrubbedInvariantHolds,
          },
        },
        rubric_eval_gate_accuracy: {
          controls: ["EU AI Act Art. 15", "ISO-42001 A.9.3"],
          suites_total: suitesTotal,
          enforce_gate_enabled: enforcedSuites,
          enforce_gate_coverage_pct: enforceGateCoveragePct,
          runs_in_window: totalEvalRuns,
          passed_runs: passedEvalRuns,
          failed_runs: failedEvalRuns,
          pass_rate_pct: passRatePct,
          mean_score: meanScore,
        },
      },
      framework_controls: frameworkControls,
    };

    const canonicalBundleJcs = canonicalizeJcs(payloadJson);
    const bundleJcsSha256 = await sha256Hex(canonicalBundleJcs);
    const sigBuf = new Uint8Array(
      await crypto.subtle.sign(
        { name: "Ed25519" },
        signer.privateKey,
        new TextEncoder().encode(canonicalBundleJcs) as BufferSource,
      ),
    );
    const bundleSigB64 = bytesToBase64(sigBuf);

    let r2WormKey: string | null = null;
    if (complianceEnv.ARTIFACTS && typeof complianceEnv.ARTIFACTS.put === "function") {
      const candidateKey = `compliance-worm/${auth.orgId}/bundle-${bundleId}.json`;
      const wormDocument = canonicalizeJcs({
        bundle_id: bundleId,
        org_id: auth.orgId,
        framework,
        bundle_jcs_sha256: bundleJcsSha256,
        merkle_root_sha256: merkleRootSha256,
        abac_digest_sha256: abacDigestSha256,
        ed25519_pub_b64: signer.publicKeySpkiB64,
        bundle_sig_b64: bundleSigB64,
        payload_json: payloadJson,
        worm_retention: "immutable",
        created_at: createdAt,
      });
      await complianceEnv.ARTIFACTS.put(candidateKey, wormDocument, {
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "application/json; charset=utf-8" },
        customMetadata: {
          worm_retention: "immutable",
          framework,
          bundle_jcs_sha256: bundleJcsSha256,
        },
      });
      r2WormKey = candidateKey;
    }

    const markdownReport = renderComplianceMarkdownReport({
      bundleId,
      orgId: auth.orgId,
      framework,
      windowDays,
      windowStart,
      windowEnd,
      createdAt,
      bundleJcsSha256,
      merkleRootSha256,
      abacDigestSha256,
      ed25519PubB64: signer.publicKeySpkiB64,
      r2WormKey,
      sections: {
        audit_merkle_transparency: {
          chain_valid: chainVerify.valid,
          audit_event_count: chainVerify.count,
          tree_size: proofTreeSize,
          inclusion_proofs_count: inclusionProofs.length,
          merkle_checkpoint_id: merkleCheckpointId,
        },
        abac_and_capability_sandboxes: {
          policies_total: abacPolicies.length,
          policies_enforced: policiesEnforced,
          sandboxes_total: abacSandboxes.length,
          shadow_logs_in_window: shadowLogsInWindow,
        },
        kms_v2_dek_lifecycle: {
          active_dek_version: activeDekVersion,
          total_deks: kmsDekRows.length,
          active_count: activeDeks.length,
          retiring_count: retiringDeks.length,
          shredded_count: shreddedDeks.length,
          org_shredded: orgShredded,
        },
        hardware_human_oversight: {
          require_for_merge: requireForMerge,
          require_for_risky_approval: requireForRiskyApproval,
          active_passkeys_count: activePasskeysCount,
          redeemed_stepup_receipts_total: redeemedReceiptsTotal,
        },
        zero_trust_firewall_taint_dlp: {
          tool_pins_active: toolPinsActive,
          tool_pins_drift_blocked: toolPinsDriftBlocked,
          taint_marks_active: taintActive,
          egress_policies_total: egressTotal,
          replays_published: replaysPublished,
          dlp_scrubbed_invariant_holds: dlpScrubbedInvariantHolds,
        },
        rubric_eval_gate_accuracy: {
          suites_total: suitesTotal,
          enforce_gate_coverage_pct: enforceGateCoveragePct,
          runs_in_window: totalEvalRuns,
          pass_rate_pct: passRatePct,
          mean_score: meanScore,
        },
      },
      frameworkControls,
    });

    await c.env.DB.prepare(
      `INSERT INTO v10_compliance_evidence_bundles (
         id, org_id, framework, window_days, window_start, window_end,
         merkle_checkpoint_id, merkle_root_sha256, abac_digest_sha256,
         bundle_jcs_sha256, ed25519_pub_b64, bundle_sig_b64, r2_worm_key,
         summary_json, markdown_report, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        bundleId,
        auth.orgId,
        framework,
        windowDays,
        windowStart,
        windowEnd,
        merkleCheckpointId,
        merkleRootSha256,
        abacDigestSha256,
        bundleJcsSha256,
        signer.publicKeySpkiB64,
        bundleSigB64,
        r2WormKey,
        canonicalBundleJcs,
        markdownReport,
        auth.userId,
        createdAt,
      )
      .run();

    await appendImmutableAuditEvent(
      c.env.DB,
      {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: "data.export",
        action: "compliance.evidence_bundle.generated",
        targetType: "compliance_evidence_bundle",
        targetId: bundleId,
        metadata: {
          framework,
          window_days: windowDays,
          bundle_jcs_sha256: bundleJcsSha256,
          merkle_root_sha256: merkleRootSha256,
          r2_worm_key: r2WormKey,
        },
      },
      { auditChainKey },
    );

    const bundleRow: V10ComplianceBundleRow = {
      id: bundleId,
      org_id: auth.orgId,
      framework,
      window_days: windowDays,
      window_start: windowStart,
      window_end: windowEnd,
      merkle_checkpoint_id: merkleCheckpointId,
      merkle_root_sha256: merkleRootSha256,
      abac_digest_sha256: abacDigestSha256,
      bundle_jcs_sha256: bundleJcsSha256,
      ed25519_pub_b64: signer.publicKeySpkiB64,
      bundle_sig_b64: bundleSigB64,
      r2_worm_key: r2WormKey,
      summary_json: canonicalBundleJcs,
      markdown_report: markdownReport,
      created_by: auth.userId,
      created_at: createdAt,
    };

    setSecurityHeaders(c);
    return c.json(
      {
        bundle: serializeComplianceBundleRow(bundleRow),
        payload_json: payloadJson,
        markdown_report: markdownReport,
      },
      201,
    );
  });

  app.get("/orgs/:orgId/compliance/evidence-bundles", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const rawFramework = c.req.query("framework")?.trim();
    if (rawFramework && !COMPLIANCE_FRAMEWORKS.has(rawFramework as ComplianceFramework)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid framework filter.");
    }

    const rawLimit = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const limit = Math.min(Number(rawLimit), 100);

    const conditions = ["org_id = ?"];
    const params: Array<string | number> = [auth.orgId];
    if (rawFramework) {
      conditions.push("framework = ?");
      params.push(rawFramework);
    }
    params.push(limit);

    const rows = await c.env.DB.prepare(
      `SELECT id, org_id, framework, window_days, window_start, window_end,
              merkle_checkpoint_id, merkle_root_sha256, abac_digest_sha256,
              bundle_jcs_sha256, ed25519_pub_b64, bundle_sig_b64, r2_worm_key,
              summary_json, markdown_report, created_by, created_at
       FROM v10_compliance_evidence_bundles
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
      .bind(...params)
      .all<V10ComplianceBundleRow>();

    setSecurityHeaders(c);
    return c.json({
      bundles: (rows.results ?? []).map(serializeComplianceBundleRow),
    });
  });

  // Register static /verify BEFORE /:bundleId so routing is unambiguous.
  app.post("/orgs/:orgId/compliance/evidence-bundles/verify", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readJsonObjectBody(c, { allowEmpty: false, maxBytes: 524_288 });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.data;

    let payloadJson: Record<string, unknown>;
    let claimedJcsSha256: string | null;
    let ed25519PubB64: string;
    let bundleSigB64: string;

    const nestedBundle =
      body.bundle && typeof body.bundle === "object" && !Array.isArray(body.bundle)
        ? (body.bundle as Record<string, unknown>)
        : null;

    if (
      body.payload_json &&
      typeof body.payload_json === "object" &&
      !Array.isArray(body.payload_json)
    ) {
      payloadJson = body.payload_json as Record<string, unknown>;
      claimedJcsSha256 =
        typeof body.bundle_jcs_sha256 === "string"
          ? body.bundle_jcs_sha256.trim()
          : typeof nestedBundle?.bundle_jcs_sha256 === "string"
            ? nestedBundle.bundle_jcs_sha256.trim()
            : null;
      ed25519PubB64 =
        typeof body.ed25519_pub_b64 === "string"
          ? body.ed25519_pub_b64.trim()
          : typeof nestedBundle?.ed25519_pub_b64 === "string"
            ? nestedBundle.ed25519_pub_b64.trim()
            : "";
      bundleSigB64 =
        typeof body.bundle_sig_b64 === "string"
          ? body.bundle_sig_b64.trim()
          : typeof nestedBundle?.bundle_sig_b64 === "string"
            ? nestedBundle.bundle_sig_b64.trim()
            : "";
    } else if (typeof body.bundle_id === "string" && BUNDLE_ID_RE.test(body.bundle_id.trim())) {
      const stored = await c.env.DB.prepare(
        `SELECT * FROM v10_compliance_evidence_bundles WHERE id = ? AND org_id = ? LIMIT 1`,
      )
        .bind(body.bundle_id.trim(), auth.orgId)
        .first<V10ComplianceBundleRow>();
      if (!stored) {
        return jsonErr(c, 404, "NOT_FOUND", "Compliance evidence bundle was not found.");
      }
      payloadJson = safeParseJsonObject(stored.summary_json);
      claimedJcsSha256 = stored.bundle_jcs_sha256;
      ed25519PubB64 = stored.ed25519_pub_b64;
      bundleSigB64 = stored.bundle_sig_b64;
    } else {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "Provide payload_json with ed25519_pub_b64 and bundle_sig_b64, or an existing bundle_id.",
      );
    }

    if (!ed25519PubB64 || !bundleSigB64) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "ed25519_pub_b64 and bundle_sig_b64 are required for verification.",
      );
    }

    const canonicalJcs = canonicalizeJcs(payloadJson);
    const computedJcsSha256 = await sha256Hex(canonicalJcs);

    const jcsSha256Valid =
      claimedJcsSha256 === null
        ? /^[0-9a-f]{64}$/.test(computedJcsSha256)
        : /^[0-9a-f]{64}$/i.test(claimedJcsSha256) &&
          timingSafeEqualHex(computedJcsSha256, claimedJcsSha256.toLowerCase());

    const ed25519SignatureValid = await verifyMerkleSthEd25519Signature(
      ed25519PubB64,
      bundleSigB64,
      canonicalJcs,
    );

    const complianceEnv = c.env as V10ComplianceEnv;
    let keyPinnedValid: boolean;
    try {
      const configuredSigner = await resolveComplianceEd25519Signer(complianceEnv);
      keyPinnedValid = sameConstantTimeString(ed25519PubB64, configuredSigner.publicKeySpkiB64);
    } catch {
      keyPinnedValid = false;
    }

    const orgMatch = typeof payloadJson.org_id === "string" && payloadJson.org_id === auth.orgId;
    const noDekMaterialLeaked =
      !canonicalJcs.includes('"wrapped_dek_b64"') && !canonicalJcs.includes('"wrap_iv_b64"');

    let merkleProofsValid = true;
    const sections =
      payloadJson.sections &&
      typeof payloadJson.sections === "object" &&
      !Array.isArray(payloadJson.sections)
        ? (payloadJson.sections as Record<string, unknown>)
        : null;
    const auditSection =
      sections?.audit_merkle_transparency &&
      typeof sections.audit_merkle_transparency === "object" &&
      !Array.isArray(sections.audit_merkle_transparency)
        ? (sections.audit_merkle_transparency as Record<string, unknown>)
        : null;

    const topMerkleRoot =
      typeof payloadJson.merkle_root_sha256 === "string" &&
      SHA256_HEX_RE.test(payloadJson.merkle_root_sha256)
        ? payloadJson.merkle_root_sha256.toLowerCase()
        : null;
    const sectionMerkleRoot =
      typeof auditSection?.merkle_root_sha256 === "string" &&
      SHA256_HEX_RE.test(auditSection.merkle_root_sha256)
        ? auditSection.merkle_root_sha256.toLowerCase()
        : null;
    const sectionTreeSize = auditSection?.tree_size;
    const hasValidSectionTreeSize =
      typeof sectionTreeSize === "number" &&
      Number.isSafeInteger(sectionTreeSize) &&
      sectionTreeSize >= 0;
    const rawProofs = auditSection?.inclusion_proofs;

    if (
      !auditSection ||
      !topMerkleRoot ||
      !sectionMerkleRoot ||
      !timingSafeEqualHex(topMerkleRoot, sectionMerkleRoot) ||
      !hasValidSectionTreeSize ||
      !Array.isArray(rawProofs)
    ) {
      merkleProofsValid = false;
    } else if (sectionTreeSize > 0 && rawProofs.length === 0) {
      merkleProofsValid = false;
    } else if (sectionTreeSize === 0) {
      const emptyRootHex = await computeMerkleTreeHeadHex([]);
      if (rawProofs.length > 0 || !timingSafeEqualHex(sectionMerkleRoot, emptyRootHex)) {
        merkleProofsValid = false;
      }
    } else {
      for (const item of rawProofs) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          merkleProofsValid = false;
          break;
        }
        const proof = item as Record<string, unknown>;
        const seq = proof.seq;
        const entryHash = proof.entry_hash;
        const leafHashHex = proof.leaf_hash_hex;
        const leafIndex = proof.leaf_index;
        const treeSize = proof.tree_size;
        const proofRoot =
          typeof proof.root_hash_hex === "string" && SHA256_HEX_RE.test(proof.root_hash_hex)
            ? proof.root_hash_hex.toLowerCase()
            : null;
        const auditPath = proof.audit_path;

        if (
          typeof seq !== "number" ||
          !Number.isSafeInteger(seq) ||
          typeof entryHash !== "string" ||
          typeof leafHashHex !== "string" ||
          !SHA256_HEX_RE.test(leafHashHex) ||
          typeof leafIndex !== "number" ||
          !Number.isSafeInteger(leafIndex) ||
          typeof treeSize !== "number" ||
          !Number.isSafeInteger(treeSize) ||
          treeSize !== sectionTreeSize ||
          !proofRoot ||
          !Array.isArray(auditPath) ||
          !auditPath.every((step) => typeof step === "string" && SHA256_HEX_RE.test(step))
        ) {
          merkleProofsValid = false;
          break;
        }

        if (!timingSafeEqualHex(proofRoot, sectionMerkleRoot)) {
          merkleProofsValid = false;
          break;
        }

        const recomputedLeaf = await computeMerkleLeafHashHex(seq, entryHash);
        if (!timingSafeEqualHex(recomputedLeaf, leafHashHex.toLowerCase())) {
          merkleProofsValid = false;
          break;
        }

        const inclusionOk = await verifyMerkleInclusionProof({
          leafHashHex: recomputedLeaf,
          leafIndex,
          treeSize,
          rootHashHex: proofRoot,
          auditPathHex: auditPath,
        });
        if (!inclusionOk) {
          merkleProofsValid = false;
          break;
        }
      }
    }

    const checks: Record<string, boolean> = {
      jcs_sha256_valid: jcsSha256Valid,
      ed25519_signature_valid: ed25519SignatureValid,
      key_pinned_valid: keyPinnedValid,
      merkle_proofs_valid: merkleProofsValid,
      org_match: orgMatch,
      no_dek_material_leaked: noDekMaterialLeaked,
    };

    const verified = Object.values(checks).every(Boolean);

    setSecurityHeaders(c);
    return c.json({
      verified,
      bundle_jcs_sha256: computedJcsSha256,
      checks,
    });
  });

  app.get("/orgs/:orgId/compliance/evidence-bundles/:bundleId", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const bundleId = c.req.param("bundleId");
    if (!BUNDLE_ID_RE.test(bundleId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Compliance evidence bundle was not found.");
    }

    const row = await c.env.DB.prepare(
      `SELECT id, org_id, framework, window_days, window_start, window_end,
              merkle_checkpoint_id, merkle_root_sha256, abac_digest_sha256,
              bundle_jcs_sha256, ed25519_pub_b64, bundle_sig_b64, r2_worm_key,
              summary_json, markdown_report, created_by, created_at
       FROM v10_compliance_evidence_bundles
       WHERE id = ? AND org_id = ?
       LIMIT 1`,
    )
      .bind(bundleId, auth.orgId)
      .first<V10ComplianceBundleRow>();

    if (!row) {
      return jsonErr(c, 404, "NOT_FOUND", "Compliance evidence bundle was not found.");
    }

    setSecurityHeaders(c);
    return c.json({
      bundle: serializeComplianceBundleRow(row),
      payload_json: safeParseJsonObject(row.summary_json),
      markdown_report: row.markdown_report,
    });
  });

  // --------------------------------------------------------------------------
  // 2. Real-Time OCSF v1.1 SIEM Audit Stream & Webhook Sinks
  // --------------------------------------------------------------------------

  app.get("/orgs/:orgId/enterprise/siem-sinks", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const rows = await c.env.DB.prepare(
      `SELECT * FROM v10_siem_stream_sinks
       WHERE org_id = ?
       ORDER BY updated_at DESC, id DESC
       LIMIT 100`,
    )
      .bind(auth.orgId)
      .all<V10SiemSinkRow>();

    setSecurityHeaders(c);
    return c.json({
      sinks: (rows.results ?? []).map(serializeSiemSinkRow),
    });
  });

  app.get("/orgs/:orgId/enterprise/siem-sinks/ocsf-preview", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const rawSinceSeq = c.req.query("since_seq") ?? "0";
    if (!/^\d+$/.test(rawSinceSeq)) {
      return jsonErr(c, 400, "INVALID_INPUT", "since_seq must be a non-negative integer.");
    }
    const sinceSeq = Number(rawSinceSeq);

    const rawLimit = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const limit = Math.min(Number(rawLimit), 200);

    const rawMinSev = c.req.query("min_severity_id") ?? "1";
    if (!/^\d+$/.test(rawMinSev) || Number(rawMinSev) < 1 || Number(rawMinSev) > 6) {
      return jsonErr(c, 400, "INVALID_INPUT", "min_severity_id must be between 1 and 6.");
    }
    const minSeverityId = Number(rawMinSev);

    const rowsRes = await c.env.DB.prepare(
      `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
              category, action, target_type, target_id, metadata_json, ip_hash, created_at
       FROM org_immutable_audit_logs
       WHERE org_id = ? AND seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
    )
      .bind(auth.orgId, sinceSeq, limit)
      .all<AuditLogOcsfInput>();

    const rows = rowsRes.results ?? [];
    const events = rows
      .map((row) => mapAuditEventToOcsfV1_1(row))
      .filter((ev) => ev.severity_id >= minSeverityId);
    const maxSeq = rows.length > 0 ? rows[rows.length - 1]!.seq : sinceSeq;

    setSecurityHeaders(c);
    return c.json({
      ocsf_version: "1.1.0",
      since_seq: sinceSeq,
      max_seq: maxSeq,
      events,
    });
  });

  app.post("/orgs/:orgId/enterprise/siem-sinks", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const bodyRes = await readJsonObjectBody(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.data;

    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 120) {
      return jsonErr(c, 400, "INVALID_INPUT", "name must be a non-empty string (<= 120 chars).");
    }

    const rawProvider = typeof body.provider === "string" ? body.provider.trim() : "";
    if (!SIEM_PROVIDERS.has(rawProvider as SiemProvider)) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "provider must be one of datadog, splunk_hec, panther, generic_ocsf, r2_worm.",
      );
    }
    const provider = rawProvider as SiemProvider;

    const authHeaderName =
      body.auth_header_name === undefined
        ? "Authorization"
        : typeof body.auth_header_name === "string"
          ? body.auth_header_name.trim()
          : "";
    if (!isAllowedSiemAuthHeaderName(authHeaderName)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid or reserved auth_header_name.");
    }

    const rawMinSeverity = body.min_severity_id === undefined ? 1 : body.min_severity_id;
    if (
      typeof rawMinSeverity !== "number" ||
      !Number.isSafeInteger(rawMinSeverity) ||
      rawMinSeverity < 1 ||
      rawMinSeverity > 6
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "min_severity_id must be an integer between 1 and 6.",
      );
    }

    let endpointUrl: string | null = null;
    let r2Prefix: string | null = null;

    if (provider === "r2_worm") {
      if (
        body.r2_prefix !== undefined &&
        body.r2_prefix !== null &&
        typeof body.r2_prefix !== "string"
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid r2_prefix.");
      }
      const rawPrefix =
        typeof body.r2_prefix === "string" && body.r2_prefix.trim().length > 0
          ? body.r2_prefix
          : `siem-ocsf/${auth.orgId}`;
      const prefixRes = validateTenantR2Prefix(rawPrefix, auth.orgId);
      if (!prefixRes.ok) {
        return jsonErr(c, prefixRes.status, prefixRes.code, prefixRes.message);
      }
      r2Prefix = prefixRes.prefix;
    } else {
      const rawUrl = typeof body.endpoint_url === "string" ? body.endpoint_url.trim() : "";
      if (!rawUrl || rawUrl.length > 2048) {
        return jsonErr(c, 400, "INVALID_INPUT", "endpoint_url is required for HTTP SIEM sinks.");
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return jsonErr(c, 400, "INVALID_INPUT", "endpoint_url must be a valid HTTPS URL.");
      }
      if (parsedUrl.protocol !== "https:") {
        return jsonErr(c, 400, "HTTPS_REQUIRED", "SIEM endpoint_url must use HTTPS.");
      }
      const egress = await resolveAndPinSafeEgressTarget(rawUrl, runtimeFetch, {
        requireDnsAnswer: true,
      });
      if (!egress.ok) {
        return jsonErr(
          c,
          400,
          egress.reason,
          "SIEM endpoint_url was rejected by SSRF egress policy.",
        );
      }
      endpointUrl = egress.url.toString();
    }

    const rawAuthSecret =
      body.auth_secret === undefined || body.auth_secret === null
        ? null
        : typeof body.auth_secret === "string"
          ? body.auth_secret.trim()
          : undefined;
    if (rawAuthSecret === undefined) {
      return jsonErr(c, 400, "INVALID_INPUT", "auth_secret must be a string or null.");
    }

    const rawSigningSecret =
      body.signing_secret === undefined
        ? `siem_whsec_${randomHex(24)}`
        : typeof body.signing_secret === "string"
          ? body.signing_secret.trim()
          : "";
    if (rawSigningSecret.length < 8 || rawSigningSecret.length > 512) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "signing_secret must be between 8 and 512 characters.",
      );
    }

    let authSecretEnc: string | null = null;
    let signingSecretEnc: string;
    try {
      signingSecretEnc = await encryptOrgEnvelopeV2(c.env, auth.orgId, rawSigningSecret);
      if (rawAuthSecret && rawAuthSecret.length > 0) {
        authSecretEnc = await encryptOrgEnvelopeV2(c.env, auth.orgId, rawAuthSecret);
      }
    } catch (err) {
      const mapped = mapKmsErrorResponse(c, err);
      if (mapped) return mapped;
      throw err;
    }

    const sinkId = `siem_${randomHex(16)}`;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO v10_siem_stream_sinks (
         id, org_id, name, provider, endpoint_url, r2_prefix,
         auth_header_name, auth_secret_enc, signing_secret_enc,
         min_severity_id, cursor_seq, consecutive_failures, status,
         last_delivered_at, last_error_code, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'active', NULL, NULL, ?, ?, ?)`,
    )
      .bind(
        sinkId,
        auth.orgId,
        name,
        provider,
        endpointUrl,
        r2Prefix,
        authHeaderName,
        authSecretEnc,
        signingSecretEnc,
        rawMinSeverity,
        auth.userId,
        nowIso,
        nowIso,
      )
      .run();

    await appendImmutableAuditEvent(
      c.env.DB,
      {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: "data.export",
        action: "siem.sink.created",
        targetType: "siem_sink",
        targetId: sinkId,
        metadata: {
          provider,
          min_severity_id: rawMinSeverity,
          has_auth_secret: Boolean(authSecretEnc),
        },
      },
      { auditChainKey: resolveAuditChainKey(c.env, false) },
    );

    const sinkRow: V10SiemSinkRow = {
      id: sinkId,
      org_id: auth.orgId,
      name,
      provider,
      endpoint_url: endpointUrl,
      r2_prefix: r2Prefix,
      auth_header_name: authHeaderName,
      auth_secret_enc: authSecretEnc,
      signing_secret_enc: signingSecretEnc,
      min_severity_id: rawMinSeverity,
      cursor_seq: 0,
      consecutive_failures: 0,
      status: "active",
      last_delivered_at: null,
      last_error_code: null,
      created_by: auth.userId,
      created_at: nowIso,
      updated_at: nowIso,
    };

    setSecurityHeaders(c);
    return c.json({ sink: serializeSiemSinkRow(sinkRow) }, 201);
  });

  app.patch("/orgs/:orgId/enterprise/siem-sinks/:sinkId", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const sinkId = c.req.param("sinkId");
    if (!SIEM_SINK_ID_RE.test(sinkId)) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM v10_siem_stream_sinks WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(sinkId, auth.orgId)
      .first<V10SiemSinkRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    const bodyRes = await readJsonObjectBody(c);
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.data;

    let name = existing.name;
    let endpointUrl = existing.endpoint_url;
    let r2Prefix = existing.r2_prefix;
    let authHeaderName = existing.auth_header_name;
    let authSecretEnc = existing.auth_secret_enc;
    let signingSecretEnc = existing.signing_secret_enc;
    let minSeverityId = existing.min_severity_id;
    let status: SiemSinkStatus = existing.status;
    let consecutiveFailures = existing.consecutive_failures;
    let lastErrorCode = existing.last_error_code;

    if (body.name !== undefined) {
      if (
        typeof body.name !== "string" ||
        body.name.trim().length === 0 ||
        body.name.trim().length > 120
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "name must be a non-empty string (<= 120 chars).");
      }
      name = body.name.trim();
    }

    if (body.auth_header_name !== undefined) {
      if (
        typeof body.auth_header_name !== "string" ||
        !isAllowedSiemAuthHeaderName(body.auth_header_name.trim())
      ) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid or reserved auth_header_name.");
      }
      authHeaderName = body.auth_header_name.trim();
    }

    if (body.min_severity_id !== undefined) {
      if (
        typeof body.min_severity_id !== "number" ||
        !Number.isSafeInteger(body.min_severity_id) ||
        body.min_severity_id < 1 ||
        body.min_severity_id > 6
      ) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "min_severity_id must be an integer between 1 and 6.",
        );
      }
      minSeverityId = body.min_severity_id;
    }

    if (body.status !== undefined) {
      if (body.status !== "active" && body.status !== "paused") {
        return jsonErr(c, 400, "INVALID_INPUT", "status must be active or paused.");
      }
      status = body.status;
      if (status === "active" && existing.status === "circuit_open") {
        consecutiveFailures = 0;
        lastErrorCode = null;
      }
    }

    if (body.endpoint_url !== undefined) {
      if (existing.provider === "r2_worm") {
        return jsonErr(c, 400, "INVALID_INPUT", "r2_worm sinks do not accept endpoint_url.");
      }
      if (typeof body.endpoint_url !== "string" || body.endpoint_url.trim().length === 0) {
        return jsonErr(c, 400, "INVALID_INPUT", "endpoint_url must be a valid HTTPS URL.");
      }
      const rawUrl = body.endpoint_url.trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return jsonErr(c, 400, "INVALID_INPUT", "endpoint_url must be a valid HTTPS URL.");
      }
      if (parsedUrl.protocol !== "https:") {
        return jsonErr(c, 400, "HTTPS_REQUIRED", "SIEM endpoint_url must use HTTPS.");
      }
      const egress = await resolveAndPinSafeEgressTarget(rawUrl, runtimeFetch, {
        requireDnsAnswer: true,
      });
      if (!egress.ok) {
        return jsonErr(
          c,
          400,
          egress.reason,
          "SIEM endpoint_url was rejected by SSRF egress policy.",
        );
      }
      endpointUrl = egress.url.toString();
    }

    if (body.r2_prefix !== undefined) {
      if (existing.provider !== "r2_worm") {
        return jsonErr(c, 400, "INVALID_INPUT", "r2_prefix is only valid for r2_worm sinks.");
      }
      if (typeof body.r2_prefix !== "string") {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid r2_prefix.");
      }
      const prefixRes = validateTenantR2Prefix(body.r2_prefix, auth.orgId);
      if (!prefixRes.ok) {
        return jsonErr(c, prefixRes.status, prefixRes.code, prefixRes.message);
      }
      r2Prefix = prefixRes.prefix;
    }

    try {
      if (body.auth_secret !== undefined) {
        if (body.auth_secret === null || body.auth_secret === "") {
          authSecretEnc = null;
        } else if (typeof body.auth_secret === "string") {
          authSecretEnc = await encryptOrgEnvelopeV2(c.env, auth.orgId, body.auth_secret.trim());
        } else {
          return jsonErr(c, 400, "INVALID_INPUT", "auth_secret must be a string or null.");
        }
      }
      if (body.signing_secret !== undefined) {
        if (
          typeof body.signing_secret !== "string" ||
          body.signing_secret.trim().length < 8 ||
          body.signing_secret.trim().length > 512
        ) {
          return jsonErr(
            c,
            400,
            "INVALID_INPUT",
            "signing_secret must be between 8 and 512 characters.",
          );
        }
        signingSecretEnc = await encryptOrgEnvelopeV2(
          c.env,
          auth.orgId,
          body.signing_secret.trim(),
        );
      }
    } catch (err) {
      const mapped = mapKmsErrorResponse(c, err);
      if (mapped) return mapped;
      throw err;
    }

    const updatedAt = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE v10_siem_stream_sinks
       SET name = ?, endpoint_url = ?, r2_prefix = ?, auth_header_name = ?,
           auth_secret_enc = ?, signing_secret_enc = ?, min_severity_id = ?,
           consecutive_failures = ?, status = ?, last_error_code = ?, updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(
        name,
        endpointUrl,
        r2Prefix,
        authHeaderName,
        authSecretEnc,
        signingSecretEnc,
        minSeverityId,
        consecutiveFailures,
        status,
        lastErrorCode,
        updatedAt,
        sinkId,
        auth.orgId,
      )
      .run();

    const updatedRow: V10SiemSinkRow = {
      ...existing,
      name,
      endpoint_url: endpointUrl,
      r2_prefix: r2Prefix,
      auth_header_name: authHeaderName,
      auth_secret_enc: authSecretEnc,
      signing_secret_enc: signingSecretEnc,
      min_severity_id: minSeverityId,
      consecutive_failures: consecutiveFailures,
      status,
      last_error_code: lastErrorCode,
      updated_at: updatedAt,
    };

    setSecurityHeaders(c);
    return c.json({ sink: serializeSiemSinkRow(updatedRow) });
  });

  app.delete("/orgs/:orgId/enterprise/siem-sinks/:sinkId", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const sinkId = c.req.param("sinkId");
    if (!SIEM_SINK_ID_RE.test(sinkId)) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    const deleted = await c.env.DB.prepare(
      `DELETE FROM v10_siem_stream_sinks WHERE id = ? AND org_id = ?`,
    )
      .bind(sinkId, auth.orgId)
      .run();

    if ((deleted.meta?.changes ?? 0) === 0) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    await appendImmutableAuditEvent(
      c.env.DB,
      {
        orgId: auth.orgId,
        actorType: "human",
        actorId: auth.userId,
        category: "data.export",
        action: "siem.sink.deleted",
        targetType: "siem_sink",
        targetId: sinkId,
      },
      { auditChainKey: resolveAuditChainKey(c.env, false) },
    );

    setSecurityHeaders(c);
    return c.json({ deleted: true, sink_id: sinkId });
  });

  app.post("/orgs/:orgId/enterprise/siem-sinks/:sinkId/flush", async (c) => {
    const auth = await requireHumanOrgComplianceAdmin(c);
    if (!auth.ok) return auth.response;

    const sinkId = c.req.param("sinkId");
    if (!SIEM_SINK_ID_RE.test(sinkId)) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    const bodyRes = await readJsonObjectBody(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const rawLimit = bodyRes.data.limit === undefined ? 100 : bodyRes.data.limit;
    if (
      typeof rawLimit !== "number" ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > 500
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be an integer between 1 and 500.");
    }
    const batchLimit = rawLimit;

    const sink = await c.env.DB.prepare(
      `SELECT * FROM v10_siem_stream_sinks WHERE id = ? AND org_id = ? LIMIT 1`,
    )
      .bind(sinkId, auth.orgId)
      .first<V10SiemSinkRow>();
    if (!sink) {
      return jsonErr(c, 404, "NOT_FOUND", "SIEM sink was not found.");
    }

    if (sink.status === "paused") {
      return jsonErr(c, 409, "SIEM_SINK_PAUSED", "SIEM sink is currently paused.");
    }
    if (sink.status === "circuit_open") {
      return jsonErr(
        c,
        409,
        "SIEM_CIRCUIT_OPEN",
        "SIEM sink circuit breaker is open after repeated delivery failures. Reset status to active via PATCH to resume.",
      );
    }

    const flushResult = await flushSingleSiemSink(c.env, sink, batchLimit);
    if (flushResult.ok) {
      setSecurityHeaders(c);
      return c.json(flushResult.payload);
    }
    if (flushResult.kind === "kms_error") {
      const mapped = mapKmsErrorResponse(c, flushResult.error);
      if (mapped) return mapped;
      throw flushResult.error;
    }
    if (flushResult.kind === "invalid") {
      return jsonErr(c, flushResult.status, flushResult.code, flushResult.message);
    }

    setSecurityHeaders(c);
    return c.json(
      {
        delivered: false,
        provider: flushResult.provider,
        http_status: flushResult.httpStatus,
        cursor_seq: flushResult.cursorSeq,
        consecutive_failures: flushResult.consecutiveFailures,
        sink_status: flushResult.sinkStatus,
        error: {
          code: flushResult.isDnsRebindFailure
            ? flushResult.errorCode
            : flushResult.sinkStatus === "circuit_open"
              ? "SIEM_CIRCUIT_OPEN"
              : "SIEM_DELIVERY_FAILED",
          message:
            flushResult.sinkStatus === "circuit_open"
              ? "SIEM sink delivery failed and circuit breaker opened."
              : "SIEM sink delivery failed.",
          request_id: c.get("requestId"),
        },
      },
      flushResult.isDnsRebindFailure ? 400 : 502,
    );
  });

  // --------------------------------------------------------------------------
  // 3. Self-Healing Autonomous Watchdog & Chaos Resilience Simulator
  // --------------------------------------------------------------------------

  app.get("/orgs/:orgId/rooms/:roomId/watchdog/incidents", async (c) => {
    const auth = await requireWatchdogRoomAccess(c, "read");
    if (!auth.ok) return auth.response;

    const rawKind = c.req.query("incident_kind")?.trim();
    if (rawKind && !WATCHDOG_INCIDENT_KINDS.has(rawKind as WatchdogIncidentKind)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid incident_kind filter.");
    }

    const rawLimit = c.req.query("limit") ?? "50";
    if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1) {
      return jsonErr(c, 400, "INVALID_INPUT", "limit must be a positive integer.");
    }
    const limit = Math.min(Number(rawLimit), 200);

    const conditions = ["org_id = ?", "room_id = ?"];
    const params: Array<string | number> = [auth.actor.orgId, auth.actor.roomId];
    if (rawKind) {
      conditions.push("incident_kind = ?");
      params.push(rawKind);
    }
    params.push(limit);

    const rows = await c.env.DB.prepare(
      `SELECT * FROM v10_watchdog_incidents
       WHERE ${conditions.join(" AND ")}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
      .bind(...params)
      .all<V10WatchdogIncidentRow>();

    setSecurityHeaders(c);
    return c.json({
      incidents: (rows.results ?? []).map(serializeWatchdogIncidentRow),
    });
  });

  app.post("/orgs/:orgId/rooms/:roomId/watchdog/scan", async (c) => {
    const auth = await requireWatchdogRoomAccess(c, "scan");
    if (!auth.ok) return auth.response;
    const { orgId, roomId, actorId } = auth.actor;

    const bodyRes = await readJsonObjectBody(c, { allowEmpty: true });
    if (!bodyRes.ok) return bodyRes.response;
    const body = bodyRes.data;

    const dryRun = body.dry_run === undefined ? false : body.dry_run;
    if (typeof dryRun !== "boolean") {
      return jsonErr(c, 400, "INVALID_INPUT", "dry_run must be a boolean.");
    }

    const rawSimulateFault = body.simulate_fault === undefined ? null : body.simulate_fault;
    if (
      rawSimulateFault !== null &&
      (typeof rawSimulateFault !== "string" ||
        !WATCHDOG_SIMULATE_FAULTS.has(rawSimulateFault as WatchdogSimulateFault))
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "simulate_fault must be null or one of orphaned_task, dag_cycle, expired_lease, stuck_turn.",
      );
    }
    const simulateFault = rawSimulateFault as WatchdogSimulateFault | null;

    const rawStuckTimeout =
      body.stuck_timeout_seconds === undefined
        ? DEFAULT_STUCK_TURN_TIMEOUT_SECONDS
        : body.stuck_timeout_seconds;
    if (
      typeof rawStuckTimeout !== "number" ||
      !Number.isSafeInteger(rawStuckTimeout) ||
      rawStuckTimeout < 1 ||
      rawStuckTimeout > 86_400
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "stuck_timeout_seconds must be an integer between 1 and 86400.",
      );
    }

    const scanResult = await executeWatchdogRoomScan(c.env, {
      orgId,
      roomId,
      actorType: "human",
      actorId,
      dryRun,
      simulateFault,
      stuckTimeoutSeconds: rawStuckTimeout,
    });

    setSecurityHeaders(c);
    return c.json(scanResult);
  });
}

type SingleSiemFlushResult =
  | { ok: true; eventsCount: number; payload: Record<string, unknown> }
  | { ok: false; kind: "kms_error"; error: unknown }
  | { ok: false; kind: "invalid"; status: 400 | 403 | 503; code: string; message: string }
  | {
      ok: false;
      kind: "delivery_failed";
      isDnsRebindFailure: boolean;
      provider: SiemProvider;
      httpStatus: number | null;
      cursorSeq: number;
      consecutiveFailures: number;
      sinkStatus: SiemSinkStatus;
      errorCode: string;
    };

async function flushSingleSiemSink(
  env: Env,
  sink: V10SiemSinkRow,
  batchLimit: number,
): Promise<SingleSiemFlushResult> {
  const orgId = sink.org_id;

  // Decrypt secrets via KMS v2 BEFORE delivery — fails closed with 410 if org is crypto-shredded.
  let signingSecret: string;
  let authSecret: string | null = null;
  try {
    signingSecret = await decryptOrgEnvelopeV2(env, orgId, sink.signing_secret_enc);
    if (sink.auth_secret_enc) {
      authSecret = await decryptOrgEnvelopeV2(env, orgId, sink.auth_secret_enc);
    }
  } catch (err) {
    return { ok: false, kind: "kms_error", error: err };
  }

  // Defensively validate persisted sink target parameters before delivery (even if 0 events).
  let validatedR2Prefix: string | null = null;
  const trimmedAuthHeaderName = sink.auth_header_name.trim();
  if (sink.provider === "r2_worm") {
    const rawPrefix =
      sink.r2_prefix && sink.r2_prefix.trim().length > 0 ? sink.r2_prefix : `siem-ocsf/${orgId}`;
    const prefixRes = validateTenantR2Prefix(rawPrefix, orgId);
    if (!prefixRes.ok) {
      return {
        ok: false,
        kind: "invalid",
        status: prefixRes.status,
        code: prefixRes.code,
        message: prefixRes.message,
      };
    }
    validatedR2Prefix = prefixRes.prefix;
  } else if (!isAllowedSiemAuthHeaderName(trimmedAuthHeaderName)) {
    return {
      ok: false,
      kind: "invalid",
      status: 400,
      code: "INVALID_INPUT",
      message: "Invalid or reserved auth_header_name.",
    };
  }

  const rowsRes = await env.DB.prepare(
    `SELECT id, org_id, seq, prev_hash, entry_hash, actor_type, actor_id,
            category, action, target_type, target_id, metadata_json, ip_hash, created_at
     FROM org_immutable_audit_logs
     WHERE org_id = ? AND seq > ?
     ORDER BY seq ASC
     LIMIT ?`,
  )
    .bind(orgId, sink.cursor_seq, batchLimit)
    .all<AuditLogOcsfInput>();

  const rows = rowsRes.results ?? [];
  if (rows.length === 0) {
    return {
      ok: true,
      eventsCount: 0,
      payload: {
        delivered: true,
        provider: sink.provider,
        events_count: 0,
        from_seq: null,
        to_seq: null,
        cursor_seq: sink.cursor_seq,
        r2_worm_key: null,
      },
    };
  }

  const fromSeq = rows[0]!.seq;
  const toSeq = rows[rows.length - 1]!.seq;
  const events = rows
    .map((row) => mapAuditEventToOcsfV1_1(row))
    .filter((ev) => ev.severity_id >= sink.min_severity_id);
  const nowIso = new Date().toISOString();

  if (events.length === 0) {
    await env.DB.prepare(
      `UPDATE v10_siem_stream_sinks
       SET cursor_seq = CASE WHEN cursor_seq < ? THEN ? ELSE cursor_seq END,
           updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(toSeq, toSeq, nowIso, sink.id, orgId)
      .run();

    return {
      ok: true,
      eventsCount: 0,
      payload: {
        delivered: true,
        provider: sink.provider,
        events_count: 0,
        skipped_below_severity: rows.length,
        from_seq: fromSeq,
        to_seq: toSeq,
        cursor_seq: toSeq,
        r2_worm_key: null,
      },
    };
  }

  if (sink.provider === "r2_worm") {
    const complianceEnv = env as V10ComplianceEnv;
    if (!complianceEnv.ARTIFACTS || typeof complianceEnv.ARTIFACTS.put !== "function") {
      return {
        ok: false,
        kind: "invalid",
        status: 503,
        code: "R2_UNAVAILABLE",
        message: "ARTIFACTS R2 bucket is not bound.",
      };
    }
    const prefix = validatedR2Prefix ?? `siem-ocsf/${orgId}`;
    const wormKey = `${prefix}/${sink.id}/${fromSeq}-${toSeq}.ndjson`;
    const ndjsonBody = events.map((ev) => canonicalizeJcs(ev)).join("\n") + "\n";

    await complianceEnv.ARTIFACTS.put(wormKey, ndjsonBody, {
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "application/x-ndjson; charset=utf-8" },
      customMetadata: {
        ocsf_version: "1.1.0",
        cursor_range: `${fromSeq}-${toSeq}`,
        worm_retention: "immutable",
      },
    });

    await env.DB.prepare(
      `UPDATE v10_siem_stream_sinks
       SET cursor_seq = CASE WHEN cursor_seq < ? THEN ? ELSE cursor_seq END,
           consecutive_failures = 0,
           last_delivered_at = ?,
           last_error_code = NULL,
           updated_at = ?
       WHERE id = ? AND org_id = ?`,
    )
      .bind(toSeq, toSeq, nowIso, nowIso, sink.id, orgId)
      .run();

    return {
      ok: true,
      eventsCount: events.length,
      payload: {
        delivered: true,
        provider: sink.provider,
        events_count: events.length,
        from_seq: fromSeq,
        to_seq: toSeq,
        cursor_seq: toSeq,
        r2_worm_key: wormKey,
      },
    };
  }

  if (!sink.endpoint_url) {
    return {
      ok: false,
      kind: "invalid",
      status: 400,
      code: "INVALID_INPUT",
      message: "HTTP SIEM sink is missing endpoint_url.",
    };
  }

  const pinnedTarget = await resolveAndPinSafeEgressTarget(sink.endpoint_url, runtimeFetch, {
    requireDnsAnswer: true,
  });
  if (!pinnedTarget.ok || pinnedTarget.pinnedIps.length === 0) {
    const reason = pinnedTarget.ok ? "SSRF_DNS_UNRESOLVED" : pinnedTarget.reason;
    return {
      ok: false,
      kind: "invalid",
      status: 400,
      code: reason,
      message: "SIEM endpoint_url was rejected by SSRF IP-pinning security policy.",
    };
  }
  if (pinnedTarget.url.protocol !== "https:") {
    return {
      ok: false,
      kind: "invalid",
      status: 400,
      code: "HTTPS_REQUIRED",
      message: "SIEM endpoint_url must use HTTPS.",
    };
  }

  const pinnedFetch = createIpPinnedFetch(
    runtimeFetch,
    pinnedTarget.hostname,
    pinnedTarget.pinnedIps,
    runtimeFetch,
  );

  const rawBody = JSON.stringify({
    ocsf_version: "1.1.0",
    provider: sink.provider,
    org_id: orgId,
    sink_id: sink.id,
    cursor_range: `${fromSeq}-${toSeq}`,
    events,
  });
  const ts = Math.floor(Date.now() / 1000);
  const hmac = await hmacSha256Hex(signingSecret, `${ts}.${rawBody}`);

  const headers: Record<string, string> = {};
  if (authSecret) {
    if (trimmedAuthHeaderName.toLowerCase() === "authorization" && !authSecret.includes(" ")) {
      headers[trimmedAuthHeaderName] =
        sink.provider === "splunk_hec" ? `Splunk ${authSecret}` : `Bearer ${authSecret}`;
    } else {
      headers[trimmedAuthHeaderName] = authSecret;
    }
  }
  headers["content-type"] = "application/json; charset=utf-8";
  headers["x-kumiro-ocsf-version"] = "1.1.0";
  headers["x-kumiro-cursor-range"] = `${fromSeq}-${toSeq}`;
  headers["x-kumiro-signature-256"] = `t=${ts},v1=${hmac}`;

  let httpStatus: number | null = null;
  let errorCode: string;
  let isDnsRebindFailure = false;

  try {
    const res = await fetchWithAbortTimeout(
      pinnedFetch,
      pinnedTarget.url.toString(),
      {
        method: "POST",
        redirect: "manual",
        headers,
        body: rawBody,
      },
      SIEM_HTTP_TIMEOUT_MS,
    );
    httpStatus = res.status;
    if (res.status >= 200 && res.status < 300) {
      await env.DB.prepare(
        `UPDATE v10_siem_stream_sinks
         SET cursor_seq = CASE WHEN cursor_seq < ? THEN ? ELSE cursor_seq END,
             consecutive_failures = 0,
             last_delivered_at = ?,
             last_error_code = NULL,
             updated_at = ?
         WHERE id = ? AND org_id = ?`,
      )
        .bind(toSeq, toSeq, nowIso, nowIso, sink.id, orgId)
        .run();

      return {
        ok: true,
        eventsCount: events.length,
        payload: {
          delivered: true,
          provider: sink.provider,
          http_status: res.status,
          events_count: events.length,
          from_seq: fromSeq,
          to_seq: toSeq,
          cursor_seq: toSeq,
          r2_worm_key: null,
        },
      };
    }
    errorCode = `HTTP_${res.status}`;
  } catch (err) {
    if (err instanceof EgressDnsRebindError) {
      isDnsRebindFailure = true;
      errorCode = err.code;
    } else {
      errorCode = "SIEM_NETWORK_ERROR";
    }
  }

  const nextFailures = sink.consecutive_failures + 1;
  const nextStatus: SiemSinkStatus =
    nextFailures >= SIEM_CIRCUIT_OPEN_THRESHOLD ? "circuit_open" : sink.status;

  await env.DB.prepare(
    `UPDATE v10_siem_stream_sinks
     SET consecutive_failures = ?,
         status = ?,
         last_error_code = ?,
         updated_at = ?
     WHERE id = ? AND org_id = ?`,
  )
    .bind(nextFailures, nextStatus, errorCode, nowIso, sink.id, orgId)
    .run();

  await recordScrubbedSiemDeadLetter(env.DB, {
    orgId,
    sinkId: sink.id,
    provider: sink.provider,
    fromSeq,
    toSeq,
    eventsCount: events.length,
    attempts: nextFailures,
    httpStatus,
    errorCode: errorCode ?? "SIEM_DELIVERY_FAILED",
    sinkStatus: nextStatus,
    createdAt: nowIso,
  });

  return {
    ok: false,
    kind: "delivery_failed",
    isDnsRebindFailure,
    provider: sink.provider,
    httpStatus,
    cursorSeq: sink.cursor_seq,
    consecutiveFailures: nextFailures,
    sinkStatus: nextStatus,
    errorCode,
  };
}

/**
 * Bounded periodic SIEM OCSF flush sweep executed from Worker scheduled().
 * Performs zero D1 work when V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED !== "1".
 */
export async function flushActiveSiemSinks(
  env: Env,
  maxSinks = 20,
): Promise<{ checked: number; delivered: number; failed: number; events: number }> {
  if (!isUltraFlagEnabled(env, "V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED")) {
    return { checked: 0, delivered: 0, failed: 0, events: 0 };
  }
  const boundedLimit = Number.isFinite(maxSinks)
    ? Math.max(0, Math.min(100, Math.floor(maxSinks)))
    : 20;
  if (boundedLimit === 0) {
    return { checked: 0, delivered: 0, failed: 0, events: 0 };
  }

  const sinksRes = await env.DB.prepare(
    `SELECT s.*
     FROM v10_siem_stream_sinks s
     JOIN organizations o ON o.id = s.org_id AND o.status = 'active'
     WHERE s.status = 'active'
       AND EXISTS (
         SELECT 1 FROM org_immutable_audit_logs a
         WHERE a.org_id = s.org_id AND a.seq > s.cursor_seq
       )
     ORDER BY COALESCE(s.last_delivered_at, '') ASC, s.updated_at ASC, s.id ASC
     LIMIT ?`,
  )
    .bind(boundedLimit)
    .all<V10SiemSinkRow>();

  let checked = 0;
  let delivered = 0;
  let failed = 0;
  let events = 0;

  for (const sink of sinksRes.results ?? []) {
    checked += 1;
    try {
      const res = await flushSingleSiemSink(env, sink, 100);
      if (res.ok) {
        if (res.eventsCount > 0) {
          delivered += 1;
          events += res.eventsCount;
        }
      } else {
        failed += 1;
      }
    } catch {
      failed += 1;
    }
  }

  return { checked, delivered, failed, events };
}

async function executeWatchdogRoomScan(
  env: Env,
  params: {
    orgId: string;
    roomId: string;
    actorType: ImmutableAuditActorType;
    actorId: string;
    dryRun: boolean;
    simulateFault: WatchdogSimulateFault | null;
    stuckTimeoutSeconds: number;
    skipAuditWhenClean?: boolean;
  },
): Promise<{
  resilience_score: number;
  dry_run: boolean;
  findings: Array<Record<string, unknown>>;
  incidents_created: ReturnType<typeof serializeWatchdogIncidentRow>[];
}> {
  const {
    orgId,
    roomId,
    actorType,
    actorId,
    dryRun,
    simulateFault,
    stuckTimeoutSeconds,
    skipAuditWhenClean = false,
  } = params;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const stuckCutoffIso = new Date(nowMs - stuckTimeoutSeconds * 1000).toISOString();

  // Load room state cleanly in parallel (100% read-only phase).
  const [
    roomTasksRes,
    roomDepsRes,
    roomLeasesRes,
    activeAgentsRes,
    trippedBreakersRes,
    stalledRunsRes,
  ] = await Promise.all([
    env.DB.prepare(
      `SELECT t.id, t.title, t.state, t.assignee_id, t.version, t.created_at, t.updated_at,
                e.status AS assignee_status,
                rm.status AS room_membership_status
         FROM tasks t
         LEFT JOIN employees e ON e.id = t.assignee_id AND e.org_id = t.org_id
         LEFT JOIN room_memberships rm
           ON rm.org_id = t.org_id AND rm.room_id = t.room_id
          AND rm.employee_id = t.assignee_id AND rm.status = 'active'
         WHERE t.org_id = ? AND t.room_id = ?
         ORDER BY t.created_at ASC, t.id ASC`,
    )
      .bind(orgId, roomId)
      .all<{
        id: string;
        title: string;
        state: string;
        assignee_id: string | null;
        version: number;
        created_at: string;
        updated_at: string;
        assignee_status: string | null;
        room_membership_status: string | null;
      }>(),
    env.DB.prepare(
      `SELECT td.task_id, td.depends_on, child.state AS child_state, parent.state AS parent_state
         FROM task_dependencies td
         JOIN tasks child ON child.id = td.task_id AND child.org_id = td.org_id
         JOIN tasks parent ON parent.id = td.depends_on AND parent.org_id = td.org_id
         WHERE td.org_id = ? AND child.room_id = ? AND parent.room_id = ?
         ORDER BY td.task_id ASC, td.depends_on ASC`,
    )
      .bind(orgId, roomId, roomId)
      .all<{
        task_id: string;
        depends_on: string;
        child_state: string;
        parent_state: string;
      }>(),
    env.DB.prepare(
      `SELECT l.id, l.org_id, l.room_id, l.task_id, l.employee_id, l.repo, l.paths_json, l.expires_at
         FROM leases l
         WHERE l.org_id = ?
           AND l.status = 'active'
           AND (
             l.room_id = ?
             OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = l.task_id AND t.org_id = l.org_id AND t.room_id = ?)
           )
         ORDER BY l.expires_at ASC, l.id ASC`,
    )
      .bind(orgId, roomId, roomId)
      .all<{
        id: string;
        org_id: string;
        room_id: string | null;
        task_id: string;
        employee_id: string;
        repo: string;
        paths_json: string;
        expires_at: string;
      }>(),
    env.DB.prepare(
      `SELECT rm.employee_id, e.display_name
         FROM room_memberships rm
         JOIN employees e ON e.id = rm.employee_id AND e.org_id = rm.org_id
         LEFT JOIN room_roles rr
           ON rr.org_id = rm.org_id
          AND rr.room_id = rm.room_id
          AND rr.actor_type = 'employee'
          AND rr.actor_id = rm.employee_id
         WHERE rm.org_id = ?
           AND rm.room_id = ?
           AND rm.status = 'active'
           AND e.status = 'active'
           AND COALESCE(rr.role, 'member') != 'agent_readonly'
         ORDER BY rm.joined_at ASC, rm.employee_id ASC`,
    )
      .bind(orgId, roomId)
      .all<{ employee_id: string; display_name: string }>(),
    env.DB.prepare(
      `SELECT DISTINCT employee_id
         FROM v9_circuit_breaker_trips
         WHERE org_id = ? AND room_id = ? AND status = 'tripped' AND employee_id IS NOT NULL`,
    )
      .bind(orgId, roomId)
      .all<{ employee_id: string }>(),
    env.DB.prepare(
      `SELECT id, employee_id, trigger_seq, provider, model, created_at
         FROM hosted_runner_runs
         WHERE org_id = ? AND room_id = ? AND status = 'running' AND created_at <= ?
         ORDER BY created_at ASC, id ASC`,
    )
      .bind(orgId, roomId, stuckCutoffIso)
      .all<{
        id: string;
        employee_id: string;
        trigger_seq: number;
        provider: string;
        model: string;
        created_at: string;
      }>(),
  ]);

  const roomTasks = roomTasksRes.results ?? [];
  const roomDeps = roomDepsRes.results ?? [];
  const activeLeases = roomLeasesRes.results ?? [];
  const activeAgents = activeAgentsRes.results ?? [];
  const trippedEmployees = new Set((trippedBreakersRes.results ?? []).map((r) => r.employee_id));
  const stalledRuns = stalledRunsRes.results ?? [];

  const taskById = new Map(roomTasks.map((t) => [t.id, t]));

  // Score healthy active standby agents (excluding tripped circuit breakers).
  const activeLoadByEmp = new Map<string, number>();
  const completedByEmp = new Map<string, number>();
  for (const t of roomTasks) {
    if (!t.assignee_id) continue;
    if (
      t.state === "QUEUED" ||
      t.state === "DELIVERED" ||
      t.state === "ACKNOWLEDGED" ||
      t.state === "WORKING" ||
      t.state === "REVISION"
    ) {
      activeLoadByEmp.set(t.assignee_id, (activeLoadByEmp.get(t.assignee_id) ?? 0) + 1);
    } else if (t.state === "COMPLETED") {
      completedByEmp.set(t.assignee_id, (completedByEmp.get(t.assignee_id) ?? 0) + 1);
    }
  }

  const pickHealthyFallbackAgent = (excludeIds: ReadonlySet<string>): string | null => {
    const candidates = activeAgents
      .filter((a) => !trippedEmployees.has(a.employee_id) && !excludeIds.has(a.employee_id))
      .map((a) => ({
        employeeId: a.employee_id,
        score:
          100 +
          (completedByEmp.get(a.employee_id) ?? 0) * 5 -
          (activeLoadByEmp.get(a.employee_id) ?? 0) * 15,
      }))
      .sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.employeeId.localeCompare(b.employeeId),
      );
    return candidates[0]?.employeeId ?? null;
  };

  const createEscalationApproval = async (
    targetId: string,
    taskId: string | null,
    reason: string,
    details: Record<string, unknown>,
  ): Promise<string | null> => {
    if (dryRun) return null;
    const approvalId = `rap_${randomHex(16)}`;
    const expiresAt = new Date(nowMs + 24 * 3_600_000).toISOString();
    await env.DB.prepare(
      `INSERT INTO risky_action_approvals (
           id, org_id, room_id, task_id, action_kind, target, payload_json,
           estimated_cost_cents, requested_by_type, requested_by_id, status,
           channel, decision_note, decided_by, decided_at, expires_at, created_at
         ) VALUES (?, ?, ?, ?, 'external_send', ?, ?, 0, ?, ?, 'pending', 'console', NULL, NULL, NULL, ?, ?)`,
    )
      .bind(
        approvalId,
        orgId,
        roomId,
        taskId,
        `watchdog:escalate:${targetId}`,
        redactSecrets(JSON.stringify({ reason, ...details })),
        actorType === "human" ? "human" : "employee",
        actorId,
        expiresAt,
        nowIso,
      )
      .run();
    return approvalId;
  };

  const findings: Array<Record<string, unknown>> = [];
  const incidentsCreated: ReturnType<typeof serializeWatchdogIncidentRow>[] = [];
  const handledTaskIds = new Set<string>();

  const recordFindingAndMaybePersist = async (input: {
    incidentKind: WatchdogIncidentKind;
    targetId: string;
    previousEmployeeId: string | null;
    reassignedEmployeeId: string | null;
    revokedTokensCount: number;
    escalationApprovalId: string | null;
    resolutionAction: string;
    details: Record<string, unknown>;
    synthetic?: boolean;
  }): Promise<void> => {
    const finding: Record<string, unknown> = {
      incident_kind: input.incidentKind,
      target_id: input.targetId,
      previous_employee_id: input.previousEmployeeId,
      reassigned_employee_id: input.reassignedEmployeeId,
      revoked_tokens_count: input.revokedTokensCount,
      escalation_approval_id: input.escalationApprovalId,
      resolution_action: input.resolutionAction,
      synthetic: Boolean(input.synthetic),
      healed: !dryRun,
      details: input.details,
    };
    findings.push(finding);

    if (dryRun) return;

    const incidentId = `wdi_${randomHex(16)}`;
    const detailsJson = redactSecrets(
      JSON.stringify({
        ...input.details,
        ...(input.synthetic ? { synthetic: true } : {}),
      }),
    );
    const receiptPayload = canonicalizeJcs({
      id: incidentId,
      org_id: orgId,
      room_id: roomId,
      incident_kind: input.incidentKind,
      target_id: input.targetId,
      previous_employee_id: input.previousEmployeeId,
      reassigned_employee_id: input.reassignedEmployeeId,
      revoked_tokens_count: input.revokedTokensCount,
      escalation_approval_id: input.escalationApprovalId,
      resolution_action: input.resolutionAction,
      details_json: detailsJson,
      created_at: nowIso,
    });
    const receiptSha256 = await sha256Hex(receiptPayload);

    await env.DB.prepare(
      `INSERT INTO v10_watchdog_incidents (
           id, org_id, room_id, incident_kind, target_id,
           previous_employee_id, reassigned_employee_id, revoked_tokens_count,
           escalation_approval_id, resolution_action, details_json,
           receipt_sha256, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        incidentId,
        orgId,
        roomId,
        input.incidentKind,
        input.targetId,
        input.previousEmployeeId,
        input.reassignedEmployeeId,
        input.revokedTokensCount,
        input.escalationApprovalId,
        input.resolutionAction,
        detailsJson,
        receiptSha256,
        nowIso,
      )
      .run();

    incidentsCreated.push(
      serializeWatchdogIncidentRow({
        id: incidentId,
        org_id: orgId,
        room_id: roomId,
        incident_kind: input.incidentKind,
        target_id: input.targetId,
        previous_employee_id: input.previousEmployeeId,
        reassigned_employee_id: input.reassignedEmployeeId,
        revoked_tokens_count: input.revokedTokensCount,
        escalation_approval_id: input.escalationApprovalId,
        resolution_action: input.resolutionAction,
        details_json: detailsJson,
        receipt_sha256: receiptSha256,
        created_at: nowIso,
      }),
    );
  };

  const countActiveTaskEphemeralTokens = async (taskId: string): Promise<number> => {
    const countRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n
         FROM v9_ephemeral_task_tokens
         WHERE org_id = ? AND task_id = ? AND status = 'active'`,
    )
      .bind(orgId, taskId)
      .first<{ n: number }>();
    return Number(countRow?.n ?? 0);
  };

  // --- Fault Class 3: Expired Leases & Zombie Agent Ephemeral Token Fencing ---
  // Run BEFORE DAG-cycle detection so expired zombie leases are fenced first and never
  // trigger false DAG cycles against healthy tasks holding unexpired leases.
  const expiredLeaseIds = new Set<string>();
  for (const lease of activeLeases) {
    if (lease.expires_at > nowIso) continue;
    expiredLeaseIds.add(lease.id);
    let revokedTokensCount: number;
    if (dryRun) {
      const countRow = await env.DB.prepare(
        `SELECT COUNT(*) AS n
           FROM v9_ephemeral_task_tokens
           WHERE org_id = ? AND task_id = ? AND employee_id = ? AND status = 'active'`,
      )
        .bind(orgId, lease.task_id, lease.employee_id)
        .first<{ n: number }>();
      revokedTokensCount = Number(countRow?.n ?? 0);
    } else {
      const [, revokeRes] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE leases
             SET status = 'expired', released_at = COALESCE(released_at, ?)
             WHERE id = ? AND org_id = ? AND status = 'active'`,
        ).bind(nowIso, lease.id, orgId),
        env.DB.prepare(
          `UPDATE v9_ephemeral_task_tokens
             SET status = 'revoked', revoked_at = ?
             WHERE org_id = ? AND task_id = ? AND employee_id = ? AND status = 'active'`,
        ).bind(nowIso, orgId, lease.task_id, lease.employee_id),
      ]);
      revokedTokensCount = revokeRes?.meta?.changes ?? 0;
    }

    await recordFindingAndMaybePersist({
      incidentKind: "expired_lease",
      targetId: lease.id,
      previousEmployeeId: lease.employee_id,
      reassignedEmployeeId: null,
      revokedTokensCount,
      escalationApprovalId: null,
      resolutionAction: "expired_lease_and_revoked_ephemeral_tokens",
      details: {
        lease_id: lease.id,
        task_id: lease.task_id,
        repo: lease.repo,
        expires_at: lease.expires_at,
        revoked_tokens_count: revokedTokensCount,
      },
    });
  }

  // --- Fault Class 2: DAG Cycle Detection (Tarjan SCC over task_dependencies U lease_wait_edges) ---
  const terminalStates = new Set(["COMPLETED", "CANCELLED", "FAILED", "EXPIRED", "PAUSED"]);
  const graphEdges: WatchdogGraphEdge[] = [];
  for (const dep of roomDeps) {
    if (!terminalStates.has(dep.child_state) && !terminalStates.has(dep.parent_state)) {
      graphEdges.push({ from: dep.task_id, to: dep.depends_on });
    }
  }
  // Add overlapping lease wait edges ONLY between unexpired active leases of non-terminal room tasks.
  const activeLeaseInfos = activeLeases
    .filter((l) => {
      if (l.expires_at <= nowIso || expiredLeaseIds.has(l.id)) return false;
      const t = taskById.get(l.task_id);
      return t !== undefined && !terminalStates.has(t.state);
    })
    .map((l) => ({
      ...l,
      paths: safeParseStringArray(l.paths_json),
    }));
  for (let i = 0; i < activeLeaseInfos.length; i += 1) {
    for (let j = i + 1; j < activeLeaseInfos.length; j += 1) {
      const a = activeLeaseInfos[i]!;
      const b = activeLeaseInfos[j]!;
      if (
        a.task_id !== b.task_id &&
        a.repo === b.repo &&
        globsPotentiallyOverlap(a.paths, b.paths)
      ) {
        graphEdges.push({ from: a.task_id, to: b.task_id });
        graphEdges.push({ from: b.task_id, to: a.task_id });
      }
    }
  }

  const detectedCycles = detectTarjanSccCycles(graphEdges);
  for (const cycleNodes of detectedCycles) {
    const cycleTasks = cycleNodes
      .map((id) => taskById.get(id))
      .filter((t): t is NonNullable<typeof t> => t !== undefined);
    // Deterministically select victim: highest version, then newest created_at, then highest id.
    cycleTasks.sort((a, b) => {
      if (b.version !== a.version) return b.version - a.version;
      if (b.created_at !== a.created_at) return b.created_at.localeCompare(a.created_at);
      return b.id.localeCompare(a.id);
    });
    const victim = cycleTasks[0];
    const victimId = victim?.id ?? cycleNodes[cycleNodes.length - 1]!;
    handledTaskIds.add(victimId);

    let releasedLeasesCount = 0;
    let revokedTokensCount: number;
    if (dryRun) {
      revokedTokensCount = await countActiveTaskEphemeralTokens(victimId);
    } else {
      const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE tasks
             SET state = 'PAUSED', pause_reason = 'watchdog_dag_cycle_broken',
                 version = version + 1, updated_at = ?
             WHERE id = ? AND org_id = ?`,
        ).bind(nowIso, victimId, orgId),
        env.DB.prepare(
          `UPDATE leases
             SET status = 'released', released_at = ?
             WHERE org_id = ? AND task_id = ? AND status = 'active'`,
        ).bind(nowIso, orgId, victimId),
        env.DB.prepare(
          `UPDATE v9_ephemeral_task_tokens
             SET status = 'revoked', revoked_at = ?
             WHERE org_id = ? AND task_id = ? AND status = 'active'`,
        ).bind(nowIso, orgId, victimId),
      ]);
      releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
      revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
    }

    await recordFindingAndMaybePersist({
      incidentKind: "dag_cycle",
      targetId: victimId,
      previousEmployeeId: victim?.assignee_id ?? null,
      reassignedEmployeeId: null,
      revokedTokensCount,
      escalationApprovalId: null,
      resolutionAction: "paused_cycle_node_and_released_lease",
      details: {
        cycle_nodes: cycleNodes,
        victim_task_id: victimId,
        victim_version: victim?.version ?? null,
        released_leases_count: releasedLeasesCount,
        revoked_tokens_count: revokedTokensCount,
      },
    });
  }

  // --- Fault Class 1A: Orphaned Tasks (assignee NULL, suspended, or removed from room) ---
  const activeAssignedStates = new Set([
    "ASSIGNED",
    "QUEUED",
    "DELIVERED",
    "ACKNOWLEDGED",
    "WORKING",
    "REVISION",
  ]);
  for (const task of roomTasks) {
    if (handledTaskIds.has(task.id)) continue;
    if (!activeAssignedStates.has(task.state)) continue;

    const isOrphaned =
      task.assignee_id === null ||
      task.assignee_status !== "active" ||
      task.room_membership_status !== "active";
    if (!isOrphaned) continue;

    handledTaskIds.add(task.id);
    const exclude = new Set<string>();
    if (task.assignee_id) exclude.add(task.assignee_id);
    const fallbackEmployeeId = pickHealthyFallbackAgent(exclude);

    if (fallbackEmployeeId) {
      activeLoadByEmp.set(fallbackEmployeeId, (activeLoadByEmp.get(fallbackEmployeeId) ?? 0) + 1);
      let releasedLeasesCount = 0;
      let revokedTokensCount: number;
      if (dryRun) {
        revokedTokensCount = await countActiveTaskEphemeralTokens(task.id);
      } else {
        const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE tasks
               SET assignee_id = ?, state = 'QUEUED', version = version + 1, updated_at = ?
               WHERE id = ? AND org_id = ?`,
          ).bind(fallbackEmployeeId, nowIso, task.id, orgId),
          env.DB.prepare(
            `UPDATE leases
               SET status = 'released', released_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
          env.DB.prepare(
            `UPDATE v9_ephemeral_task_tokens
               SET status = 'revoked', revoked_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
        ]);
        releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
        revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
      }

      await recordFindingAndMaybePersist({
        incidentKind: "orphaned_task",
        targetId: task.id,
        previousEmployeeId: task.assignee_id,
        reassignedEmployeeId: fallbackEmployeeId,
        revokedTokensCount,
        escalationApprovalId: null,
        resolutionAction: "reassigned_to_standby_agent",
        details: {
          task_title: task.title,
          previous_state: task.state,
          orphan_reason:
            task.assignee_id === null
              ? "assignee_null"
              : task.assignee_status !== "active"
                ? "assignee_suspended"
                : "assignee_removed_from_room",
          released_leases_count: releasedLeasesCount,
          revoked_tokens_count: revokedTokensCount,
          excluded_tripped_agents: [...trippedEmployees],
        },
      });
    } else {
      let escalationApprovalId: string | null = null;
      let releasedLeasesCount = 0;
      let revokedTokensCount: number;
      if (dryRun) {
        revokedTokensCount = await countActiveTaskEphemeralTokens(task.id);
      } else {
        const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE tasks
               SET state = 'PAUSED', pause_reason = 'watchdog_orphaned_no_standby',
                   version = version + 1, updated_at = ?
               WHERE id = ? AND org_id = ?`,
          ).bind(nowIso, task.id, orgId),
          env.DB.prepare(
            `UPDATE leases
               SET status = 'released', released_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
          env.DB.prepare(
            `UPDATE v9_ephemeral_task_tokens
               SET status = 'revoked', revoked_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
        ]);
        releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
        revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
        escalationApprovalId = await createEscalationApproval(
          task.id,
          task.id,
          "orphaned_task_no_healthy_standby",
          { previous_employee_id: task.assignee_id, previous_state: task.state },
        );
      }

      await recordFindingAndMaybePersist({
        incidentKind: "orphaned_task",
        targetId: task.id,
        previousEmployeeId: task.assignee_id,
        reassignedEmployeeId: null,
        revokedTokensCount,
        escalationApprovalId,
        resolutionAction: "escalated_to_human_approval",
        details: {
          task_title: task.title,
          previous_state: task.state,
          no_healthy_standby: true,
          released_leases_count: releasedLeasesCount,
          revoked_tokens_count: revokedTokensCount,
          excluded_tripped_agents: [...trippedEmployees],
        },
      });
    }
  }

  // --- Fault Class 1B: Stranded BLOCKED tasks whose dependency parent is FAILED/CANCELLED/EXPIRED ---
  const terminalFailedParentStates = new Set(["FAILED", "CANCELLED", "EXPIRED"]);
  const strandedSeen = new Set<string>();
  for (const dep of roomDeps) {
    if (
      dep.child_state !== "BLOCKED" ||
      !terminalFailedParentStates.has(dep.parent_state) ||
      handledTaskIds.has(dep.task_id) ||
      strandedSeen.has(dep.task_id)
    ) {
      continue;
    }
    strandedSeen.add(dep.task_id);
    handledTaskIds.add(dep.task_id);
    const childTask = taskById.get(dep.task_id);

    let escalationApprovalId: string | null = null;
    let releasedLeasesCount = 0;
    let revokedTokensCount: number;
    if (dryRun) {
      revokedTokensCount = await countActiveTaskEphemeralTokens(dep.task_id);
    } else {
      const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
        env.DB.prepare(
          `UPDATE tasks
             SET state = 'PAUSED', pause_reason = 'watchdog_failed_parent_stranded',
                 version = version + 1, updated_at = ?
             WHERE id = ? AND org_id = ?`,
        ).bind(nowIso, dep.task_id, orgId),
        env.DB.prepare(
          `UPDATE leases
             SET status = 'released', released_at = ?
             WHERE org_id = ? AND task_id = ? AND status = 'active'`,
        ).bind(nowIso, orgId, dep.task_id),
        env.DB.prepare(
          `UPDATE v9_ephemeral_task_tokens
             SET status = 'revoked', revoked_at = ?
             WHERE org_id = ? AND task_id = ? AND status = 'active'`,
        ).bind(nowIso, orgId, dep.task_id),
      ]);
      releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
      revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
      escalationApprovalId = await createEscalationApproval(
        dep.task_id,
        dep.task_id,
        "failed_parent_stranded",
        { failed_parent_task_id: dep.depends_on, parent_state: dep.parent_state },
      );
    }

    await recordFindingAndMaybePersist({
      incidentKind: "failed_parent_stranded",
      targetId: dep.task_id,
      previousEmployeeId: childTask?.assignee_id ?? null,
      reassignedEmployeeId: null,
      revokedTokensCount,
      escalationApprovalId,
      resolutionAction: "paused_stranded_and_escalated",
      details: {
        failed_parent_task_id: dep.depends_on,
        parent_state: dep.parent_state,
        released_leases_count: releasedLeasesCount,
        revoked_tokens_count: revokedTokensCount,
      },
    });
  }

  // --- Fault Class 4: Stuck Turns (stalled hosted_runner_runs or stale WORKING/ACKNOWLEDGED tasks) ---
  const stalledEmployeesHandled = new Set<string>();
  for (const run of stalledRuns) {
    stalledEmployeesHandled.add(run.employee_id);
    const exclude = new Set<string>([run.employee_id]);
    const fallbackEmployeeId = pickHealthyFallbackAgent(exclude);
    const affectedTask = roomTasks.find(
      (t) =>
        !handledTaskIds.has(t.id) &&
        t.assignee_id === run.employee_id &&
        (t.state === "WORKING" || t.state === "ACKNOWLEDGED" || t.state === "DELIVERED"),
    );
    if (affectedTask) handledTaskIds.add(affectedTask.id);

    let escalationApprovalId: string | null = null;
    let resolutionAction = "failed_stuck_turn_and_reassigned_fallback";
    let releasedLeasesCount = 0;
    let revokedTokensCount = 0;

    if (fallbackEmployeeId) {
      activeLoadByEmp.set(fallbackEmployeeId, (activeLoadByEmp.get(fallbackEmployeeId) ?? 0) + 1);
      if (dryRun) {
        if (affectedTask) {
          revokedTokensCount = await countActiveTaskEphemeralTokens(affectedTask.id);
        }
      } else {
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE hosted_runner_runs
               SET status = 'failed', error_code = 'WATCHDOG_STUCK_TURN_TIMEOUT', completed_at = ?
               WHERE id = ? AND org_id = ? AND status = 'running'`,
          ).bind(nowIso, run.id, orgId),
        ];
        if (affectedTask) {
          stmts.push(
            env.DB.prepare(
              `UPDATE tasks
                 SET assignee_id = ?, state = 'QUEUED', version = version + 1, updated_at = ?
                 WHERE id = ? AND org_id = ?`,
            ).bind(fallbackEmployeeId, nowIso, affectedTask.id, orgId),
            env.DB.prepare(
              `UPDATE leases
                 SET status = 'released', released_at = ?
                 WHERE org_id = ? AND task_id = ? AND status = 'active'`,
            ).bind(nowIso, orgId, affectedTask.id),
            env.DB.prepare(
              `UPDATE v9_ephemeral_task_tokens
                 SET status = 'revoked', revoked_at = ?
                 WHERE org_id = ? AND task_id = ? AND status = 'active'`,
            ).bind(nowIso, orgId, affectedTask.id),
          );
        }
        const batchRes = await env.DB.batch(stmts);
        if (affectedTask) {
          releasedLeasesCount = batchRes[2]?.meta?.changes ?? 0;
          revokedTokensCount = batchRes[3]?.meta?.changes ?? 0;
        }
      }
    } else {
      resolutionAction = "escalated_stuck_turn_to_human_approval";
      if (dryRun) {
        if (affectedTask) {
          revokedTokensCount = await countActiveTaskEphemeralTokens(affectedTask.id);
        }
      } else {
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE hosted_runner_runs
               SET status = 'failed', error_code = 'WATCHDOG_STUCK_TURN_TIMEOUT', completed_at = ?
               WHERE id = ? AND org_id = ? AND status = 'running'`,
          ).bind(nowIso, run.id, orgId),
        ];
        if (affectedTask) {
          stmts.push(
            env.DB.prepare(
              `UPDATE tasks
                 SET state = 'PAUSED', pause_reason = 'watchdog_stuck_turn_no_standby',
                     version = version + 1, updated_at = ?
                 WHERE id = ? AND org_id = ?`,
            ).bind(nowIso, affectedTask.id, orgId),
            env.DB.prepare(
              `UPDATE leases
                 SET status = 'released', released_at = ?
                 WHERE org_id = ? AND task_id = ? AND status = 'active'`,
            ).bind(nowIso, orgId, affectedTask.id),
            env.DB.prepare(
              `UPDATE v9_ephemeral_task_tokens
                 SET status = 'revoked', revoked_at = ?
                 WHERE org_id = ? AND task_id = ? AND status = 'active'`,
            ).bind(nowIso, orgId, affectedTask.id),
          );
        }
        const batchRes = await env.DB.batch(stmts);
        if (affectedTask) {
          releasedLeasesCount = batchRes[2]?.meta?.changes ?? 0;
          revokedTokensCount = batchRes[3]?.meta?.changes ?? 0;
        }
        escalationApprovalId = await createEscalationApproval(
          run.id,
          affectedTask?.id ?? null,
          "stuck_turn_no_healthy_standby",
          {
            stalled_run_id: run.id,
            stalled_employee_id: run.employee_id,
            trigger_seq: run.trigger_seq,
          },
        );
      }
    }

    await recordFindingAndMaybePersist({
      incidentKind: "stuck_turn",
      targetId: run.id,
      previousEmployeeId: run.employee_id,
      reassignedEmployeeId: fallbackEmployeeId,
      revokedTokensCount,
      escalationApprovalId,
      resolutionAction,
      details: {
        source: "hosted_runner_runs",
        trigger_seq: run.trigger_seq,
        provider: run.provider,
        model: run.model,
        started_at: run.created_at,
        affected_task_id: affectedTask?.id ?? null,
        released_leases_count: releasedLeasesCount,
        revoked_tokens_count: revokedTokensCount,
        excluded_tripped_agents: [...trippedEmployees],
      },
    });
  }

  // Also inspect stale WORKING/ACKNOWLEDGED tasks not tied to a hosted_runner_run above.
  for (const task of roomTasks) {
    if (handledTaskIds.has(task.id)) continue;
    if (task.state !== "WORKING" && task.state !== "ACKNOWLEDGED") continue;
    if (task.updated_at > stuckCutoffIso) continue;
    if (task.assignee_id && stalledEmployeesHandled.has(task.assignee_id)) continue;

    handledTaskIds.add(task.id);
    const exclude = new Set<string>();
    if (task.assignee_id) exclude.add(task.assignee_id);
    const fallbackEmployeeId = pickHealthyFallbackAgent(exclude);

    let escalationApprovalId: string | null = null;
    let resolutionAction = "reassigned_stale_task_to_fallback";
    let releasedLeasesCount = 0;
    let revokedTokensCount: number;

    if (fallbackEmployeeId) {
      activeLoadByEmp.set(fallbackEmployeeId, (activeLoadByEmp.get(fallbackEmployeeId) ?? 0) + 1);
      if (dryRun) {
        revokedTokensCount = await countActiveTaskEphemeralTokens(task.id);
      } else {
        const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE tasks
               SET assignee_id = ?, state = 'QUEUED', version = version + 1, updated_at = ?
               WHERE id = ? AND org_id = ?`,
          ).bind(fallbackEmployeeId, nowIso, task.id, orgId),
          env.DB.prepare(
            `UPDATE leases
               SET status = 'released', released_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
          env.DB.prepare(
            `UPDATE v9_ephemeral_task_tokens
               SET status = 'revoked', revoked_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
        ]);
        releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
        revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
      }
    } else {
      resolutionAction = "escalated_stuck_turn_to_human_approval";
      if (dryRun) {
        revokedTokensCount = await countActiveTaskEphemeralTokens(task.id);
      } else {
        const [, leaseReleaseRes, tokenRevokeRes] = await env.DB.batch([
          env.DB.prepare(
            `UPDATE tasks
               SET state = 'PAUSED', pause_reason = 'watchdog_stuck_task_no_standby',
                   version = version + 1, updated_at = ?
               WHERE id = ? AND org_id = ?`,
          ).bind(nowIso, task.id, orgId),
          env.DB.prepare(
            `UPDATE leases
               SET status = 'released', released_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
          env.DB.prepare(
            `UPDATE v9_ephemeral_task_tokens
               SET status = 'revoked', revoked_at = ?
               WHERE org_id = ? AND task_id = ? AND status = 'active'`,
          ).bind(nowIso, orgId, task.id),
        ]);
        releasedLeasesCount = leaseReleaseRes?.meta?.changes ?? 0;
        revokedTokensCount = tokenRevokeRes?.meta?.changes ?? 0;
        escalationApprovalId = await createEscalationApproval(
          task.id,
          task.id,
          "stale_task_no_healthy_standby",
          { previous_employee_id: task.assignee_id, updated_at: task.updated_at },
        );
      }
    }

    await recordFindingAndMaybePersist({
      incidentKind: "stuck_turn",
      targetId: task.id,
      previousEmployeeId: task.assignee_id,
      reassignedEmployeeId: fallbackEmployeeId,
      revokedTokensCount,
      escalationApprovalId,
      resolutionAction,
      details: {
        source: "stale_task_assignment",
        task_title: task.title,
        previous_state: task.state,
        last_updated_at: task.updated_at,
        released_leases_count: releasedLeasesCount,
        revoked_tokens_count: revokedTokensCount,
        excluded_tripped_agents: [...trippedEmployees],
      },
    });
  }

  // --- Synthetic Chaos Fault Injection (zero D1 mutations when dry_run: true!) ---
  if (simulateFault !== null) {
    if (simulateFault === "dag_cycle") {
      const simCycles = detectTarjanSccCycles([
        { from: "sim_task_alpha", to: "sim_task_beta" },
        { from: "sim_task_beta", to: "sim_task_alpha" },
      ]);
      await recordFindingAndMaybePersist({
        incidentKind: "dag_cycle",
        targetId: "sim_task_beta",
        previousEmployeeId: null,
        reassignedEmployeeId: null,
        revokedTokensCount: 0,
        escalationApprovalId: null,
        resolutionAction: "paused_cycle_node_and_released_lease",
        details: {
          chaos_drill: true,
          simulated_fault: "dag_cycle",
          detected_cycles: simCycles,
        },
        synthetic: true,
      });
    } else if (simulateFault === "expired_lease") {
      await recordFindingAndMaybePersist({
        incidentKind: "expired_lease",
        targetId: "sim_lease_expired",
        previousEmployeeId: "sim_emp_zombie",
        reassignedEmployeeId: null,
        revokedTokensCount: 1,
        escalationApprovalId: null,
        resolutionAction: "expired_lease_and_revoked_ephemeral_tokens",
        details: {
          chaos_drill: true,
          simulated_fault: "expired_lease",
          simulated_ephemeral_tokens_revoked: 1,
        },
        synthetic: true,
      });
    } else if (simulateFault === "orphaned_task") {
      const fallback = pickHealthyFallbackAgent(new Set());
      await recordFindingAndMaybePersist({
        incidentKind: "orphaned_task",
        targetId: "sim_task_orphaned",
        previousEmployeeId: "sim_emp_suspended",
        reassignedEmployeeId: fallback,
        revokedTokensCount: 0,
        escalationApprovalId: null,
        resolutionAction: fallback ? "reassigned_to_standby_agent" : "escalated_to_human_approval",
        details: {
          chaos_drill: true,
          simulated_fault: "orphaned_task",
          candidate_standby_employee_id: fallback,
          excluded_tripped_agents: [...trippedEmployees],
        },
        synthetic: true,
      });
    } else if (simulateFault === "stuck_turn") {
      const fallback = pickHealthyFallbackAgent(new Set());
      await recordFindingAndMaybePersist({
        incidentKind: "stuck_turn",
        targetId: "sim_runner_stuck",
        previousEmployeeId: "sim_emp_stalled",
        reassignedEmployeeId: fallback,
        revokedTokensCount: 0,
        escalationApprovalId: null,
        resolutionAction: fallback
          ? "failed_stuck_turn_and_reassigned_fallback"
          : "escalated_stuck_turn_to_human_approval",
        details: {
          chaos_drill: true,
          simulated_fault: "stuck_turn",
          candidate_standby_employee_id: fallback,
          excluded_tripped_agents: [...trippedEmployees],
        },
        synthetic: true,
      });
    }
  }

  // Compute Resilience Score (0..100).
  let resilienceScore = 100;
  for (const f of findings) {
    const kind = f.incident_kind as WatchdogIncidentKind;
    if (kind === "dag_cycle") {
      resilienceScore -= dryRun ? 25 : 10;
    } else if (kind === "expired_lease") {
      resilienceScore -= dryRun ? 20 : 8;
    } else {
      resilienceScore -= dryRun ? 15 : 5;
    }
  }
  resilienceScore = Math.max(0, Math.min(100, resilienceScore));

  if (!dryRun && (!skipAuditWhenClean || findings.length > 0)) {
    await appendImmutableAuditEvent(
      env.DB,
      {
        orgId,
        actorType,
        actorId,
        category: "task.approval",
        action: "watchdog.self_heal.executed",
        targetType: "room",
        targetId: roomId,
        metadata: {
          room_id: roomId,
          resilience_score: resilienceScore,
          findings_count: findings.length,
          incidents_created_count: incidentsCreated.length,
          incident_ids: incidentsCreated.map((i) => i.id),
          simulate_fault: simulateFault,
        },
      },
      { auditChainKey: resolveAuditChainKey(env, false) },
    );
  }

  return {
    resilience_score: resilienceScore,
    dry_run: dryRun,
    findings,
    incidents_created: incidentsCreated,
  };
}

/**
 * Bounded periodic self-healing watchdog sweep executed from Worker scheduled().
 * Performs zero D1 work when V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED !== "1".
 */
export async function runPeriodicWatchdogScans(
  env: Env,
  maxRooms = 20,
): Promise<{ scanned: number; findings: number; incidents: number; failed: number }> {
  if (!isUltraFlagEnabled(env, "V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED")) {
    return { scanned: 0, findings: 0, incidents: 0, failed: 0 };
  }
  const boundedLimit = Number.isFinite(maxRooms)
    ? Math.max(0, Math.min(100, Math.floor(maxRooms)))
    : 20;
  if (boundedLimit === 0) {
    return { scanned: 0, findings: 0, incidents: 0, failed: 0 };
  }

  const roomsRes = await env.DB.prepare(
    `SELECT r.id AS room_id, r.org_id
     FROM rooms r
     JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
     WHERE r.status = 'active'
       AND (
         EXISTS (
           SELECT 1 FROM leases l
           WHERE l.org_id = r.org_id AND l.room_id = r.id AND l.status = 'active'
         )
         OR EXISTS (
           SELECT 1 FROM leases l
           JOIN tasks t ON t.id = l.task_id AND t.org_id = l.org_id
           WHERE l.org_id = r.org_id AND t.room_id = r.id AND l.status = 'active'
         )
         OR EXISTS (
           SELECT 1 FROM tasks t
           WHERE t.org_id = r.org_id AND t.room_id = r.id
             AND t.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED', 'PAUSED')
         )
         OR EXISTS (
           SELECT 1 FROM hosted_runner_runs h
           WHERE h.org_id = r.org_id AND h.room_id = r.id AND h.status = 'running'
         )
       )
     ORDER BY r.created_at DESC, r.id ASC
     LIMIT ?`,
  )
    .bind(boundedLimit)
    .all<{ room_id: string; org_id: string }>();

  let scanned = 0;
  let findings = 0;
  let incidents = 0;
  let failed = 0;

  for (const row of roomsRes.results ?? []) {
    try {
      const result = await executeWatchdogRoomScan(env, {
        orgId: row.org_id,
        roomId: row.room_id,
        actorType: "system",
        actorId: "system:watchdog",
        dryRun: false,
        simulateFault: null,
        stuckTimeoutSeconds: DEFAULT_STUCK_TURN_TIMEOUT_SECONDS,
        skipAuditWhenClean: true,
      });
      scanned += 1;
      findings += result.findings.length;
      incidents += result.incidents_created.length;
    } catch {
      failed += 1;
    }
  }

  return { scanned, findings, incidents, failed };
}
