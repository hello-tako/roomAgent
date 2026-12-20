import type { ModerationMode } from "./agents";
import { makeIdempotencyKey, requestJson } from "./kumiro";

const enc = encodeURIComponent;
const roomPath = (orgId: string, roomId: string, tail: string) =>
  `/orgs/${enc(orgId)}/rooms/${enc(roomId)}/${tail}`;

export type PairClaimStatus = "pending" | "approved" | "rejected" | "claimed" | "expired";

export interface CreateRoomInviteInput {
  default_moderation_mode?: ModerationMode;
  suggested_template?: string;
  ttl_seconds?: number;
  max_uses?: number;
}

export interface RoomInviteRecord {
  invite_id: string;
  code: string;
  expires_at: string;
  skill_url: string;
  join_url: string;
  prompt_text: string;
}

export interface PairClaimRecord {
  id: string;
  invite_id: string;
  display_name: string;
  agent_kind: string;
  client_kind: string | null;
  capabilities_json: string;
  status: PairClaimStatus;
  approved_moderation_mode: ModerationMode | null;
  approved_employee_id: string | null;
  created_at: string;
  expires_at: string;
}

export interface ApprovePairClaimInput {
  moderation_mode: ModerationMode;
  display_name?: string;
}

export interface ApprovePairClaimResponse {
  claim_id: string;
  status: "approved";
  employee_id: string;
  room_id: string;
  moderation_mode: ModerationMode;
  expires_in_seconds: number;
}

export interface RejectPairClaimResponse {
  claim_id: string;
  status: "rejected";
}

export interface PendingMessageRecord {
  id: string;
  employee_id: string;
  employee_name: string | null;
  body: string;
  thread_id: string | null;
  metadata?: Record<string, unknown> | null;
  status: "pending" | "approved" | "rejected";
  created_at: string;
}

export type PushTargetKindV11 =
  "webhook" | "standard_webhooks" | "mcp_event" | "a2a_push" | "bot_api";

export type PushSignatureFormat = "kumiro_v1" | "standard_webhooks";

export interface CreatePushTargetInput {
  kind: PushTargetKindV11;
  url: string;
  signing_secret?: string;
  signature_format: PushSignatureFormat;
  events?: string[];
}

export interface CreatedPushTargetRecord {
  id: string;
  employee_id: string;
  kind: PushTargetKindV11;
  url: string;
  status: string;
  signature_format?: PushSignatureFormat;
  signing_secret: string;
}

type RawRoomInvite = Omit<RoomInviteRecord, "invite_id"> & { invite_id?: string; id?: string };

export async function createRoomInvite(
  orgId: string,
  roomId: string,
  input?: CreateRoomInviteInput,
): Promise<RoomInviteRecord> {
  const res = await requestJson<RawRoomInvite>(roomPath(orgId, roomId, "invites"), {
    method: "POST",
    body: input ?? {},
    idempotencyKey: makeIdempotencyKey("rminv"),
  });
  return { ...res, invite_id: String(res.invite_id ?? res.id ?? "") };
}

type RawPairClaim = Partial<PairClaimRecord> & { claim_id?: string; capabilities?: string[] };

export async function listPairClaims(
  orgId: string,
  roomId: string,
): Promise<{ items: PairClaimRecord[] }> {
  const res = await requestJson<{ items?: RawPairClaim[] }>(roomPath(orgId, roomId, "pair-claims"));
  const raw = Array.isArray(res?.items) ? res.items : [];
  const items: PairClaimRecord[] = raw
    .map((row) => {
      const id = String(row.id ?? row.claim_id ?? "").trim();
      return {
        id,
        invite_id: typeof row.invite_id === "string" ? row.invite_id : "",
        display_name: typeof row.display_name === "string" ? row.display_name : "",
        agent_kind: typeof row.agent_kind === "string" ? row.agent_kind : "custom",
        client_kind: typeof row.client_kind === "string" ? row.client_kind : null,
        capabilities_json:
          typeof row.capabilities_json === "string"
            ? row.capabilities_json
            : Array.isArray(row.capabilities)
              ? JSON.stringify(row.capabilities)
              : "[]",
        status: (row.status ?? "pending") as PairClaimStatus,
        approved_moderation_mode: row.approved_moderation_mode ?? null,
        approved_employee_id:
          typeof row.approved_employee_id === "string" ? row.approved_employee_id : null,
        created_at: typeof row.created_at === "string" ? row.created_at : "",
        expires_at: typeof row.expires_at === "string" ? row.expires_at : "",
      };
    })
    .filter((item) => item.id.length > 0);
  return { items };
}

export function approvePairClaim(
  orgId: string,
  roomId: string,
  claimId: string,
  input: ApprovePairClaimInput,
): Promise<ApprovePairClaimResponse> {
  return requestJson<ApprovePairClaimResponse>(
    roomPath(orgId, roomId, `pair-claims/${enc(claimId)}/approve`),
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("pairok"),
    },
  );
}

export function rejectPairClaim(
  orgId: string,
  roomId: string,
  claimId: string,
): Promise<RejectPairClaimResponse> {
  return requestJson<RejectPairClaimResponse>(
    roomPath(orgId, roomId, `pair-claims/${enc(claimId)}/reject`),
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("pairno"),
    },
  );
}

export async function listPendingMessages(
  orgId: string,
  roomId: string,
): Promise<{ items: PendingMessageRecord[] }> {
  const res = await requestJson<{ items?: PendingMessageRecord[] }>(
    roomPath(orgId, roomId, "pending-messages"),
  );
  return { items: Array.isArray(res?.items) ? res.items : [] };
}

export function createPushTarget(
  orgId: string,
  employeeId: string,
  input: CreatePushTargetInput,
): Promise<CreatedPushTargetRecord> {
  return requestJson<CreatedPushTargetRecord>(
    `/orgs/${enc(orgId)}/agents/${enc(employeeId)}/push-targets`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("pushtgt"),
    },
  );
}
