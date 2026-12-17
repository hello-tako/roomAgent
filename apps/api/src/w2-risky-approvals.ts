import { isId, redactSecrets } from "@ai-company/domain";
import type { Context } from "hono";
import { configuredOrigin } from "./http-guard";
import { limitedBody } from "./platform-control";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { requireUltraFlag } from "./ultra-flags";
import {
  buildSignedPasskeyDeepLink,
  computeRiskyApprovalPayloadDigest,
  registerV9WebAuthnStepUpRoutes,
  verifyAndRedeemWebAuthnStepUpIfRequired,
} from "./v9-webauthn-stepup";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { hmacSha256Hex, timingSafeEqualHex } from "./webhooks-route";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

const APPROVAL_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;
const ACTION_KINDS = new Set(["merge", "external_send", "delete", "spend"]);
const CHANNELS = new Set(["console", "pwa", "slack", "telegram"]);
const CALLBACK_CHANNELS = new Set(["slack", "telegram"]);
const CALLBACK_FRESHNESS_SECONDS = 300;
const MAX_CALLBACK_BODY_BYTES = 32_768;
const MAX_PAYLOAD_BYTES = 16_384;

interface RiskyApprovalRow {
  id: string;
  org_id: string;
  room_id: string;
  task_id: string | null;
  action_kind: "merge" | "external_send" | "delete" | "spend";
  target: string;
  payload_json: string;
  estimated_cost_cents: number;
  requested_by_type: "human" | "employee";
  requested_by_id: string;
  status: "pending" | "approved" | "rejected" | "expired";
  channel: "console" | "pwa" | "slack" | "telegram";
  decision_note: string | null;
  decided_by: string | null;
  decided_at: string | null;
  expires_at: string;
  created_at: string;
}

function makeApprovalId(): string {
  return `rap_${crypto.randomUUID().replaceAll("-", "")}`;
}

function jsonErr(c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 503, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

function normalizeDecision(raw: unknown): "approved" | "rejected" | null {
  if (raw === "approve" || raw === "approved") return "approved";
  if (raw === "reject" || raw === "rejected") return "rejected";
  return null;
}

function serializeApproval(row: RiskyApprovalRow) {
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    org_id: row.org_id,
    room_id: row.room_id,
    task_id: row.task_id,
    action_kind: row.action_kind,
    target: row.target,
    payload,
    estimated_cost_cents: row.estimated_cost_cents,
    requested_by_type: row.requested_by_type,
    requested_by_id: row.requested_by_id,
    status: row.status,
    channel: row.channel,
    decision_note: row.decision_note,
    decided_by: row.decided_by,
    decided_at: row.decided_at,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

function extractCallbackSecret(env: Env): string {
  const vars = env as Env & {
    APPROVAL_CALLBACK_SECRET?: string;
    WEBHOOK_ENCRYPTION_KEY?: string;
  };
  const primary = vars.APPROVAL_CALLBACK_SECRET?.trim() ?? "";
  if (primary.length > 0) return primary;
  return vars.WEBHOOK_ENCRYPTION_KEY?.trim() ?? "";
}

function normalizeSignatureHex(header: string | undefined): string | null {
  if (!header) return null;
  let value = header.trim();
  if (value.startsWith("v1=")) value = value.slice(3);
  else if (value.startsWith("sha256=")) value = value.slice(7);
  if (!/^[0-9a-f]{64}$/i.test(value)) return null;
  return value.toLowerCase();
}

/** Registers Wave W2 risky action approval routes and signed Slack/Telegram callback endpoint. */
export function registerW2RiskyApprovalRoutes(app: ApiApp): void {
  const flag = requireUltraFlag("W2_RISKY_APPROVALS_ENABLED");
  app.use("/orgs/:orgId/rooms/:roomId/risky-approvals", flag);
  app.use("/orgs/:orgId/rooms/:roomId/risky-approvals/*", flag);
  app.use("/v1/approvals/callbacks/*", flag);

  app.post("/orgs/:orgId/rooms/:roomId/risky-approvals", async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await readJsonObj(c);
    const actionKind = typeof body?.action_kind === "string" ? body.action_kind.trim() : "";
    const target = typeof body?.target === "string" ? body.target.trim() : "";
    const taskId = body?.task_id ?? null;
    const estimatedCostCents = body?.estimated_cost_cents ?? 0;
    const ttlSeconds = body?.ttl_seconds ?? 3600;
    const channel = body?.channel === undefined ? "console" : body.channel;
    const payloadObj = body?.payload === undefined ? {} : body.payload;

    if (
      !ACTION_KINDS.has(actionKind) ||
      !target ||
      target.length > 1024 ||
      (taskId !== null && (typeof taskId !== "string" || !isId(taskId, "task"))) ||
      typeof estimatedCostCents !== "number" ||
      !Number.isSafeInteger(estimatedCostCents) ||
      estimatedCostCents < 0 ||
      typeof ttlSeconds !== "number" ||
      !Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < 60 ||
      ttlSeconds > 86_400 ||
      typeof channel !== "string" ||
      !CHANNELS.has(channel) ||
      !payloadObj ||
      typeof payloadObj !== "object" ||
      Array.isArray(payloadObj)
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid risky approval request payload.");
    }

    const sanitizedPayloadJson = redactSecrets(JSON.stringify(payloadObj));
    if (new TextEncoder().encode(sanitizedPayloadJson).length > MAX_PAYLOAD_BYTES) {
      return jsonErr(c, 400, "INVALID_INPUT", "Approval payload exceeds maximum size.");
    }

    if (taskId) {
      const task = await c.env.DB.prepare(
        `SELECT 1 FROM tasks WHERE org_id = ? AND room_id = ? AND id = ?`,
      )
        .bind(actor.orgId, actor.roomId, taskId)
        .first();
      if (!task) {
        return jsonErr(c, 404, "NOT_FOUND", "Task was not found in this room.");
      }
    }

    const approvalId = makeApprovalId();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();

    await c.env.DB.prepare(
      `INSERT INTO risky_action_approvals (
         id, org_id, room_id, task_id, action_kind, target, payload_json,
         estimated_cost_cents, requested_by_type, requested_by_id, status,
         channel, decision_note, decided_by, decided_at, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?)`,
    )
      .bind(
        approvalId,
        actor.orgId,
        actor.roomId,
        taskId,
        actionKind,
        redactSecrets(target),
        sanitizedPayloadJson,
        estimatedCostCents,
        actor.actorType,
        actor.actorId,
        channel,
        expiresAt,
        nowIso,
      )
      .run();

    await recordRoomActivity(c.env.DB, actor, `risky_approval.${actionKind}.pending`, approvalId);

    const created = await c.env.DB.prepare(
      `SELECT * FROM risky_action_approvals WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(approvalId, actor.orgId, actor.roomId)
      .first<RiskyApprovalRow>();

    return c.json(
      {
        approval: created ? serializeApproval(created) : null,
        pwa_action_payload: {
          type: "risky_approval",
          approval_id: approvalId,
          actions: ["approve", "reject"],
        },
      },
      201,
    );
  });

  app.get("/orgs/:orgId/rooms/:roomId/risky-approvals", async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const statusFilter = c.req.query("status");
    if (
      statusFilter !== undefined &&
      !["pending", "approved", "rejected", "expired"].includes(statusFilter)
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid status filter.");
    }

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE risky_action_approvals
       SET status = 'expired'
       WHERE org_id = ? AND room_id = ? AND status = 'pending' AND expires_at <= ?`,
    )
      .bind(actor.orgId, actor.roomId, nowIso)
      .run();

    const query = statusFilter
      ? c.env.DB.prepare(
          `SELECT * FROM risky_action_approvals
           WHERE org_id = ? AND room_id = ? AND status = ?
           ORDER BY created_at DESC LIMIT 100`,
        ).bind(actor.orgId, actor.roomId, statusFilter)
      : c.env.DB.prepare(
          `SELECT * FROM risky_action_approvals
           WHERE org_id = ? AND room_id = ?
           ORDER BY created_at DESC LIMIT 100`,
        ).bind(actor.orgId, actor.roomId);

    const { results } = await query.all<RiskyApprovalRow>();
    return c.json({ approvals: (results ?? []).map(serializeApproval) });
  });

  app.post("/orgs/:orgId/rooms/:roomId/risky-approvals/:approvalId/decide", async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human" || (actor.role !== "owner" && actor.role !== "approver")) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to decide risky approvals.",
      );
    }

    const approvalId = c.req.param("approvalId");
    if (!APPROVAL_ID_RE.test(approvalId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Approval request was not found.");
    }

    const body = await readJsonObj(c);
    const nextStatus = normalizeDecision(body?.decision);
    const decisionNote =
      typeof body?.decision_note === "string"
        ? redactSecrets(body.decision_note.trim()).slice(0, 1000)
        : null;
    const channel =
      typeof body?.channel === "string" && CHANNELS.has(body.channel) ? body.channel : null;

    if (!nextStatus) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        "decision must be 'approve', 'approved', 'reject', or 'rejected'.",
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM risky_action_approvals
       WHERE id = ? AND org_id = ? AND room_id = ?`,
    )
      .bind(approvalId, actor.orgId, actor.roomId)
      .first<RiskyApprovalRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Approval request was not found.");
    }

    if (existing.action_kind === "merge" && existing.requested_by_id === actor.actorId) {
      return jsonErr(
        c,
        403,
        "SELF_APPROVAL_FORBIDDEN",
        "Self-approval is forbidden for merge actions.",
      );
    }

    const nowIso = new Date().toISOString();
    if (existing.status === "pending" && existing.expires_at <= nowIso) {
      await c.env.DB.prepare(
        `UPDATE risky_action_approvals
         SET status = 'expired'
         WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending' AND expires_at <= ?`,
      )
        .bind(approvalId, actor.orgId, actor.roomId, nowIso)
        .run();
      return jsonErr(c, 409, "APPROVAL_EXPIRED", "Approval request has expired.");
    }

    if (existing.status !== "pending") {
      return jsonErr(
        c,
        409,
        "APPROVAL_ALREADY_DECIDED",
        `Approval request is already '${existing.status}'.`,
      );
    }

    if (nextStatus === "approved") {
      const payloadDigest = await computeRiskyApprovalPayloadDigest(
        existing.action_kind,
        existing.target,
        existing.payload_json,
        nextStatus,
      );
      const receiptToken =
        (typeof body?.step_up_receipt === "string" && body.step_up_receipt.trim().length > 0
          ? body.step_up_receipt.trim()
          : null) ??
        c.req.header("x-kumiro-stepup-receipt") ??
        null;
      const stepUp = await verifyAndRedeemWebAuthnStepUpIfRequired(c.env, {
        orgId: actor.orgId,
        userId: actor.actorId,
        actionScope: "risky_approval",
        targetId: approvalId,
        payloadDigest,
        receiptToken,
        estimatedCostCents: existing.estimated_cost_cents,
        actionKind: existing.action_kind,
      });
      if (!stepUp.ok) {
        return c.json(
          {
            error: {
              code: stepUp.code,
              message: stepUp.message,
              request_id: c.get("requestId"),
            },
            step_up: {
              action_scope: "risky_approval",
              target_id: approvalId,
              payload_digest: payloadDigest,
              tx_digest_sha256: stepUp.tx_digest_sha256,
            },
          },
          403,
        );
      }
    }

    const updated = await c.env.DB.prepare(
      `UPDATE risky_action_approvals
       SET status = ?,
           decision_note = ?,
           decided_by = ?,
           decided_at = ?,
           channel = COALESCE(?, channel)
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = 'pending' AND expires_at > ?
       RETURNING *`,
    )
      .bind(
        nextStatus,
        decisionNote,
        actor.actorId,
        nowIso,
        channel,
        approvalId,
        actor.orgId,
        actor.roomId,
        nowIso,
      )
      .first<RiskyApprovalRow>();

    if (!updated) {
      return jsonErr(
        c,
        409,
        "APPROVAL_ALREADY_DECIDED",
        "Approval request could not be updated because it is no longer pending.",
      );
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      `risky_approval.${updated.action_kind}.${nextStatus}`,
      approvalId,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: `risky_approval.${nextStatus}`,
      targetType: "risky_action_approval",
      targetId: approvalId,
      metadata: {
        room_id: actor.roomId,
        action_kind: updated.action_kind,
        target: updated.target,
        channel: updated.channel,
      },
    });

    return c.json({ approval: serializeApproval(updated) });
  });

  app.post("/v1/approvals/callbacks/:channel", async (c) => {
    const channel = c.req.param("channel");
    if (!CALLBACK_CHANNELS.has(channel)) {
      return jsonErr(c, 404, "NOT_FOUND", "Unsupported approval callback channel.");
    }

    const secret = extractCallbackSecret(c.env);
    if (secret.length < 16) {
      return jsonErr(
        c,
        503,
        "CALLBACK_SECRET_NOT_CONFIGURED",
        "Callback signing secret (>=16 chars) is required.",
      );
    }

    const rawBody = await limitedBody(c.req.raw, MAX_CALLBACK_BODY_BYTES);
    if (rawBody === null) {
      return jsonErr(c, 400, "INVALID_INPUT", "Callback request body is too large or invalid.");
    }

    const tsHeader = c.req.header("x-kumiro-callback-timestamp") ?? "";
    const sigHex = normalizeSignatureHex(c.req.header("x-kumiro-callback-signature"));
    if (!/^\d{10,12}$/.test(tsHeader) || !sigHex) {
      return jsonErr(
        c,
        401,
        "INVALID_CALLBACK_SIGNATURE",
        "Missing or malformed callback signature headers.",
      );
    }

    const ts = Number(tsHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > CALLBACK_FRESHNESS_SECONDS) {
      return jsonErr(
        c,
        401,
        "INVALID_CALLBACK_SIGNATURE",
        "Callback signature timestamp is outside the allowed freshness window.",
      );
    }

    const expectedSig = await hmacSha256Hex(secret, `${tsHeader}.${rawBody}`);
    if (!timingSafeEqualHex(expectedSig, sigHex)) {
      return jsonErr(c, 401, "INVALID_CALLBACK_SIGNATURE", "Callback HMAC signature mismatch.");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonErr(c, 400, "INVALID_INPUT", "Callback body must be a JSON object.");
    }

    const body = parsed as Record<string, unknown>;
    const orgId = typeof body.org_id === "string" ? body.org_id.trim() : "";
    const approvalId = typeof body.approval_id === "string" ? body.approval_id.trim() : "";
    const deciderUserId =
      typeof body.decider_user_id === "string" ? body.decider_user_id.trim() : "";
    const nextStatus = normalizeDecision(body.decision);
    const decisionNote =
      typeof body.decision_note === "string"
        ? redactSecrets(body.decision_note.trim()).slice(0, 1000)
        : null;

    if (
      !isId(orgId, "org") ||
      !APPROVAL_ID_RE.test(approvalId) ||
      !isId(deciderUserId, "usr") ||
      !nextStatus
    ) {
      return jsonErr(c, 400, "INVALID_INPUT", "Invalid callback payload fields.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM risky_action_approvals WHERE id = ? AND org_id = ?`,
    )
      .bind(approvalId, orgId)
      .first<RiskyApprovalRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Approval request was not found.");
    }

    const authRow = await c.env.DB.prepare(
      `SELECT
         ((o.created_by_user_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM organization_human_memberships m0
             WHERE m0.org_id = o.id AND m0.user_id = ? AND m0.status != 'active'
           ))
          OR EXISTS (
            SELECT 1 FROM room_roles rr
            JOIN organization_human_memberships m
              ON m.org_id = rr.org_id AND m.user_id = rr.actor_id AND m.status = 'active'
            WHERE rr.org_id = o.id AND rr.room_id = r.id
              AND rr.actor_type = 'human' AND rr.actor_id = ? AND rr.role IN ('owner', 'approver')
          )) AS can_decide
       FROM rooms r
       JOIN organizations o ON o.id = r.org_id AND o.status = 'active'
       WHERE r.org_id = ? AND r.id = ? AND r.status = 'active'`,
    )
      .bind(deciderUserId, deciderUserId, deciderUserId, orgId, existing.room_id)
      .first<{ can_decide: number }>();

    if (!authRow || authRow.can_decide !== 1) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "decider_user_id is not an active room owner or approver.",
      );
    }

    const orgPermission = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: deciderUserId,
      action: "workflow.approve",
      resourceType: "room",
      resourceId: existing.room_id,
    });
    if (orgPermission.decision !== "ALLOW") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "decider_user_id is not authorized to approve workflow actions in this room.",
      );
    }

    if (existing.action_kind === "merge" && existing.requested_by_id === deciderUserId) {
      return jsonErr(
        c,
        403,
        "SELF_APPROVAL_FORBIDDEN",
        "Self-approval is forbidden for merge actions.",
      );
    }

    const nowIso = new Date().toISOString();
    if (existing.status === "pending" && existing.expires_at <= nowIso) {
      await c.env.DB.prepare(
        `UPDATE risky_action_approvals
         SET status = 'expired'
         WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at <= ?`,
      )
        .bind(approvalId, orgId, nowIso)
        .run();
      return jsonErr(c, 409, "APPROVAL_EXPIRED", "Approval request has expired.");
    }
    if (existing.status !== "pending") {
      return jsonErr(
        c,
        409,
        "APPROVAL_ALREADY_DECIDED",
        `Approval request is already '${existing.status}'.`,
      );
    }

    if (nextStatus === "approved") {
      const payloadDigest = await computeRiskyApprovalPayloadDigest(
        existing.action_kind,
        existing.target,
        existing.payload_json,
        nextStatus,
      );
      const rawReceipt =
        typeof body.step_up_receipt === "string"
          ? body.step_up_receipt.trim()
          : (c.req.header("x-kumiro-stepup-receipt")?.trim() ?? "");
      const stepUp = await verifyAndRedeemWebAuthnStepUpIfRequired(c.env, {
        orgId,
        userId: deciderUserId,
        actionScope: "risky_approval",
        targetId: approvalId,
        payloadDigest,
        receiptToken: rawReceipt.length > 0 ? rawReceipt : null,
        estimatedCostCents: existing.estimated_cost_cents,
        actionKind: existing.action_kind,
      });
      if (!stepUp.ok) {
        const httpsOrigin = configuredOrigin(c.env)?.startsWith("https://") ? c.env : undefined;
        const signedConsoleDeepLink = await buildSignedPasskeyDeepLink(
          secret,
          {
            orgId,
            roomId: existing.room_id,
            approvalId,
            deciderUserId,
          },
          httpsOrigin,
        );
        if (rawReceipt.length === 0) {
          return c.json(
            {
              ok: false,
              step_up_required: true,
              code: "STEP_UP_WEBAUTHN_REQUIRED",
              approval_id: approvalId,
              payload_digest: payloadDigest,
              tx_digest_sha256: stepUp.tx_digest_sha256,
              passkey_deeplink_url: signedConsoleDeepLink,
            },
            202,
          );
        }
        return c.json(
          {
            ok: false,
            error: {
              code: stepUp.code,
              message: stepUp.message,
              request_id: c.get("requestId"),
            },
            step_up: {
              action_scope: "risky_approval",
              target_id: approvalId,
              payload_digest: payloadDigest,
              tx_digest_sha256: stepUp.tx_digest_sha256,
            },
            passkey_deeplink_url: signedConsoleDeepLink,
          },
          403,
        );
      }
    }

    const updated = await c.env.DB.prepare(
      `UPDATE risky_action_approvals
       SET status = ?,
           decision_note = ?,
           decided_by = ?,
           decided_at = ?,
           channel = ?
       WHERE id = ? AND org_id = ? AND status = 'pending' AND expires_at > ?
       RETURNING *`,
    )
      .bind(nextStatus, decisionNote, deciderUserId, nowIso, channel, approvalId, orgId, nowIso)
      .first<RiskyApprovalRow>();

    if (!updated) {
      return jsonErr(c, 409, "APPROVAL_ALREADY_DECIDED", "Approval request is no longer pending.");
    }

    await c.env.DB.prepare(
      `INSERT INTO room_activity (org_id, room_id, actor_id, action, subject)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        orgId,
        existing.room_id,
        deciderUserId,
        `risky_approval.${updated.action_kind}.${nextStatus}`,
        approvalId,
      )
      .run();

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId,
      actorType: "human",
      actorId: deciderUserId,
      category: "task.approval",
      action: `risky_approval.callback.${nextStatus}`,
      targetType: "risky_action_approval",
      targetId: approvalId,
      metadata: {
        room_id: existing.room_id,
        action_kind: updated.action_kind,
        target: updated.target,
        channel,
      },
    });

    return c.json({ ok: true, approval: serializeApproval(updated) });
  });

  registerV9WebAuthnStepUpRoutes(app);
}
