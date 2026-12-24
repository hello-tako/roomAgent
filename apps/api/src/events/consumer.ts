import { notifyRoom } from "@ai-company/room";
import { isId, parseDomainEvent, redactSecrets, type DomainEvent } from "@ai-company/domain";
import {
  AGENT_DELIVERY_QUEUE,
  DEAD_LETTER_QUEUE,
  DOMAIN_EVENTS_QUEUE,
  FAULT_AGENT,
  FAULT_CRASH,
  FAULT_D1,
} from "./names";
import { bumpEventCounter, takeEventFault } from "./test-seam";
import {
  ARTIFACT_VERSION_EVENT,
  HUMAN_APPROVAL_EVENT,
  QA_EVIDENCE_EVENT,
  SECURITY_EVIDENCE_EVENT,
  notifyProductionTaskEvidence,
} from "../production-task-workflow";
import {
  cancelDodoSubscriptionForRetry,
  isRealUpstreamDodoSubId,
  type BillingEnv,
} from "../billing-service";
import {
  executeChatBridgeJob,
  isChatBridgeJob,
  sanitizeChatBridgeDeadLetterPayload,
} from "../chat-bridges";
import { executeHostedRunnerJob } from "../hosted-runner";
import {
  enqueueDomainPushJobs,
  executeMcpEventJob,
  executePushDeliveryJob,
  isHostedRunnerJob,
  isMcpEventJob,
  isPushDeadLetterNotice,
  isPushDeliveryJob,
  recordPushDeadLetter,
} from "../push-queue";
import type { TrustedEgressProvider } from "../webhooks-route";
import { DeliveryInProgress } from "../room-approvals";
import { isUltraFlagEnabled } from "../ultra-flags";
import {
  isSpeculativeBranchRoom,
  recordSpeculativeShadowOutbound,
} from "../v10-time-travel-branching";
import { executeEmailRoomWakeJob, isEmailRoomWakeJob } from "../v11-email-room";
import { enqueueMcpEventDeliveries } from "../v11-mcp-events";
import { autoExtractLessonFromEvent } from "../v14-agent-memory";
import { evaluateProactiveAmbientWakes, isAmbientClassifyJob } from "../v14-ambient-classifier";
import { isV7GatewayEnabled } from "../v7-flag";
import { recordSensitiveAuditIfEnabled } from "../w1-audit-log";
import { dispatchW5PublicApiWebhooks } from "../w5-public-api-sdk";
import { recordServerUsageMeters } from "../w7-metering-billing";
import {
  isTransactionalEmailQueueJob,
  markTransactionalEmailDeadLetter,
  processTransactionalEmailJob,
} from "../w8-status-emails";

const DELIVERY_TIMEOUT_MS = 5_000;
const MCP_EXTENDED_EVENT_TYPES = new Set([
  "message.created",
  "room.message.created",
  "room.message.mentioned",
  "task.updated",
  "approval.requested",
]);
const TASK_UPDATE_MCP_EVENT_TYPES = new Set([
  "task.acknowledged",
  "task.delivered",
  "task.started",
  "task.submitted",
  "task.revision_requested",
  "task.approved",
  "task.completed",
  "task.paused",
  "task.resumed",
  "task.failed",
  "task.cancelled",
]);

interface McpExtendedDomainEvent {
  eventId: string;
  orgId: string;
  roomId: string;
  type:
    | "message.created"
    | "room.message.created"
    | "room.message.mentioned"
    | "task.updated"
    | "approval.requested";
  payload: Record<string, unknown>;
  mentionedEmployeeIds: string[];
}

function collectEmployeeIds(raw: unknown, out: Set<string>): void {
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string" && isId(item, "emp")) {
      out.add(item);
    }
  }
}

function extractMentionedEmployeeIds(
  rec: Record<string, unknown>,
  payload: Record<string, unknown>,
): string[] {
  const ids = new Set<string>();
  collectEmployeeIds(rec.mentioned_employee_ids, ids);
  collectEmployeeIds(payload.mentioned_employee_ids, ids);
  collectEmployeeIds(payload.mentions, ids);
  if (typeof payload.mentions_json === "string" && payload.mentions_json.length > 0) {
    try {
      collectEmployeeIds(JSON.parse(payload.mentions_json), ids);
    } catch {
      // Ignore malformed mentions_json.
    }
  }
  return [...ids];
}

function parseMcpExtendedDomainEvent(value: unknown): McpExtendedDomainEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (rec.event_version !== undefined && rec.event_version !== 1) return null;
  if (
    typeof rec.type !== "string" ||
    !MCP_EXTENDED_EVENT_TYPES.has(rec.type) ||
    typeof rec.event_id !== "string" ||
    rec.event_id.length === 0 ||
    rec.event_id.length > 128 ||
    typeof rec.org_id !== "string" ||
    !isId(rec.org_id, "org") ||
    typeof rec.room_id !== "string" ||
    !isId(rec.room_id, "room")
  ) {
    return null;
  }
  const payload =
    rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : {};
  return {
    eventId: rec.event_id,
    orgId: rec.org_id,
    roomId: rec.room_id,
    type: rec.type as McpExtendedDomainEvent["type"],
    payload,
    mentionedEmployeeIds: extractMentionedEmployeeIds(rec, payload),
  };
}

type EventBindings = BillingEnv;

interface DodoCancelRetryJob {
  kind: "v12_dodo_cancel_retry";
  org_id: string;
  dodo_subscription_id: string;
}

function isDodoCancelRetryJob(value: unknown): value is DodoCancelRetryJob {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.kind === "v12_dodo_cancel_retry" &&
    typeof rec.org_id === "string" &&
    typeof rec.dodo_subscription_id === "string"
  );
}

async function processDodoCancelRetryJob(
  env: EventBindings,
  job: DodoCancelRetryJob,
): Promise<void> {
  const orgId = job.org_id.trim();
  const subId = job.dodo_subscription_id.trim();
  if (!orgId || !subId || /[\r\n\0/]/.test(subId) || subId.length > 160) {
    return;
  }
  const isSynthetic =
    subId.startsWith("admin_trial:") ||
    subId.startsWith("admin_override:") ||
    subId.startsWith("legacy_v2:") ||
    subId.startsWith("sub_local_") ||
    subId.startsWith("sub_local:");
  if (isSynthetic || !isRealUpstreamDodoSubId(subId)) {
    if (isSynthetic) {
      const nowIso = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE billing_subscriptions
           SET dodo_cancel_pending = 0, updated_at = ?
           WHERE org_id = ? AND dodo_subscription_id = ? AND dodo_cancel_pending = 1`,
        ).bind(nowIso, orgId, subId),
        env.DB.prepare(
          `UPDATE organizations
           SET deletion_status = 'ready', updated_at = ?
           WHERE id = ?
             AND deletion_status = 'deletion_retry_pending'
             AND NOT EXISTS (
               SELECT 1 FROM billing_subscriptions
               WHERE org_id = ? AND dodo_cancel_pending = 1 AND dodo_subscription_id != ?
             )`,
        ).bind(nowIso, orgId, orgId, subId),
      ]);
    }
    return;
  }

  const res = await cancelDodoSubscriptionForRetry(env, orgId, subId);
  const nowIso = new Date().toISOString();
  if (res.ok) {
    await env.DB.prepare(
      `UPDATE organizations
       SET deletion_status = 'ready', updated_at = ?
       WHERE id = ?
         AND deletion_status = 'deletion_retry_pending'
         AND NOT EXISTS (
           SELECT 1 FROM billing_subscriptions
           WHERE org_id = ? AND dodo_cancel_pending = 1 AND dodo_subscription_id != ?
         )`,
    )
      .bind(nowIso, orgId, orgId, subId)
      .run();
    return;
  }
  if (res.status === 0 || res.status >= 500 || res.status === 429 || res.status === 408) {
    // Bump updated_at so ORDER BY updated_at ASC LIMIT 20 rotates fairly across pending orgs.
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET updated_at = ?
       WHERE org_id = ? AND dodo_subscription_id = ? AND dodo_cancel_pending = 1`,
    )
      .bind(nowIso, orgId, subId)
      .run()
      .catch(() => {});
    throw new EventDeliveryError(`DODO_CANCEL_HTTP_${res.status}`);
  }
  const isPermanentClientError =
    res.status === 400 || res.status === 404 || res.status === 410 || res.status === 422;
  if (isPermanentClientError) {
    const nextProviderStatus =
      res.status === 404 || res.status === 410 ? "cancelled" : `cancel_rejected_${res.status}`;
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE billing_subscriptions
         SET dodo_cancel_pending = 0,
             provider_status = CASE WHEN lower(status) = 'refunded' THEN provider_status ELSE ? END,
             updated_at = ?
         WHERE org_id = ? AND dodo_subscription_id = ? AND dodo_cancel_pending = 1`,
      ).bind(nextProviderStatus, nowIso, orgId, subId),
      env.DB.prepare(
        `UPDATE organizations
         SET deletion_status = 'ready', updated_at = ?
         WHERE id = ?
           AND deletion_status = 'deletion_retry_pending'
           AND NOT EXISTS (
             SELECT 1 FROM billing_subscriptions
             WHERE org_id = ? AND dodo_cancel_pending = 1 AND dodo_subscription_id != ?
           )`,
      ).bind(nowIso, orgId, orgId, subId),
    ]);
    await recordSensitiveAuditIfEnabled(env, {
      orgId,
      actorType: "system",
      actorId: "v12_dodo_cancel_retry",
      category: "billing.event",
      action: "billing.dodo_cancel_retry.permanent_error",
      targetType: "subscription",
      targetId: subId,
      metadata: { status: res.status, provider_status: nextProviderStatus },
    }).catch(() => {});
  } else {
    // Non-permanent 4xx (e.g. 401/403 credential issue): rotate updated_at so other orgs are not starved.
    await env.DB.prepare(
      `UPDATE billing_subscriptions
       SET updated_at = ?
       WHERE org_id = ? AND dodo_subscription_id = ? AND dodo_cancel_pending = 1`,
    )
      .bind(nowIso, orgId, subId)
      .run()
      .catch(() => {});
  }
  console.error(
    JSON.stringify({
      level: "error",
      scope: "v12_dodo_cancel_retry",
      org_id: orgId,
      status: res.status,
      cleared: isPermanentClientError,
    }),
  );
}

export async function handleQueue(
  batch: MessageBatch<unknown>,
  env: EventBindings,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  testEgressProvider?: TrustedEgressProvider & { kind: "test" },
): Promise<void> {
  void ctx;
  for (const message of batch.messages) {
    try {
      await dispatch(batch.queue, message, env, testEgressProvider);
      message.ack();
    } catch (error) {
      if (error instanceof DeliveryInProgress) {
        message.retry({ delaySeconds: 16 });
        continue;
      }
      noteFailure(batch.queue, error);
      message.retry();
    }
  }
}

async function dispatch(
  queue: string,
  message: Message<unknown>,
  env: EventBindings,
  testEgressProvider?: TrustedEgressProvider & { kind: "test" },
): Promise<void> {
  if (queue === DOMAIN_EVENTS_QUEUE || queue.endsWith("-domain-events")) {
    await consumeDomain(message, env);
    return;
  }
  if (queue === AGENT_DELIVERY_QUEUE || queue.endsWith("-agent-delivery")) {
    await consumeDelivery(message, env, testEgressProvider);
    return;
  }
  if (queue === DEAD_LETTER_QUEUE || queue.endsWith("-dead-letter")) {
    await consumeDeadLetter(message, env, queue);
    return;
  }
  throw new EventDeliveryError("UNKNOWN_QUEUE");
}

async function consumeDomain(message: Message<unknown>, env: EventBindings): Promise<void> {
  if (isTransactionalEmailQueueJob(message.body)) {
    const outcome = await processTransactionalEmailJob(env, message.body);
    if (!outcome.ok && outcome.retryable) {
      if (outcome.code === "EMAIL_CLAIM_IN_PROGRESS") {
        throw new DeliveryInProgress("EMAIL_CLAIM_IN_PROGRESS");
      }
      throw new EventDeliveryError(outcome.code);
    }
    return;
  }
  if (isDodoCancelRetryJob(message.body)) {
    await processDodoCancelRetryJob(env, message.body);
    return;
  }
  if (isAmbientClassifyJob(message.body)) {
    await evaluateProactiveAmbientWakes(env, message.body);
    return;
  }
  await bumpEventCounter(env, "domain");
  if (await takeEventFault(env, FAULT_CRASH)) {
    throw new EventDeliveryError("CONSUMER_CRASH");
  }
  if (await takeEventFault(env, FAULT_D1)) {
    throw new EventDeliveryError("D1_UNAVAILABLE");
  }
  const event = parseDomainEvent(message.body);
  if (!event) {
    const mcpEvent = parseMcpExtendedDomainEvent(message.body);
    if (!mcpEvent) {
      throw new EventDeliveryError("INVALID_EVENT");
    }
    if (
      mcpEvent.payload.source === "inbound_webhook" ||
      mcpEvent.payload.agent_turn_paused === true ||
      mcpEvent.payload.bridge_allow_agent_trigger === false ||
      (mcpEvent.payload.actor_type === "external_chat" &&
        mcpEvent.payload.bridge_allow_agent_trigger !== true)
    )
      return;
    if (await isSpeculativeBranchRoom(env.DB, mcpEvent.orgId, mcpEvent.roomId)) {
      return;
    }
    const basePayload = {
      event_id: mcpEvent.eventId,
      room_id: mcpEvent.roomId,
      type: mcpEvent.type,
      payload: mcpEvent.payload,
    };
    if (mcpEvent.type === "message.created" || mcpEvent.type === "room.message.created") {
      await enqueueMcpEventDeliveries(env, {
        orgId: mcpEvent.orgId,
        roomId: mcpEvent.roomId,
        eventId: mcpEvent.eventId,
        eventType: "room.message.created",
        payload: basePayload,
      });
      if (mcpEvent.mentionedEmployeeIds.length > 0) {
        await enqueueMcpEventDeliveries(env, {
          orgId: mcpEvent.orgId,
          roomId: mcpEvent.roomId,
          eventId: mcpEvent.eventId,
          eventType: "room.message.mentioned",
          payload: basePayload,
          targetEmployeeIds: mcpEvent.mentionedEmployeeIds,
        });
      }
    } else if (mcpEvent.type === "room.message.mentioned") {
      if (mcpEvent.mentionedEmployeeIds.length > 0) {
        await enqueueMcpEventDeliveries(env, {
          orgId: mcpEvent.orgId,
          roomId: mcpEvent.roomId,
          eventId: mcpEvent.eventId,
          eventType: "room.message.mentioned",
          payload: basePayload,
          targetEmployeeIds: mcpEvent.mentionedEmployeeIds,
        });
      }
    } else {
      await enqueueMcpEventDeliveries(env, {
        orgId: mcpEvent.orgId,
        roomId: mcpEvent.roomId,
        eventId: mcpEvent.eventId,
        eventType: mcpEvent.type,
        payload: basePayload,
      });
    }
    return;
  }
  const at = new Date().toISOString();
  await insertDomain(env, event, at);
  await insertAudit(env, event, at);
  if (event.type === "artifact.version.created") {
    await notifyProductionTaskEvidence(env, event.org_id, event.subject_id, ARTIFACT_VERSION_EVENT);
  } else if (event.type === "review.recorded") {
    await notifyProductionTaskEvidence(env, event.org_id, event.subject_id, QA_EVIDENCE_EVENT);
  } else if (event.type === "approval.granted" || event.type === "approval.denied") {
    await notifyProductionTaskEvidence(
      env,
      event.org_id,
      event.subject_id,
      event.payload.kind === "security" ? SECURITY_EVIDENCE_EVENT : HUMAN_APPROVAL_EVENT,
    );
  }
  if (event.type === "task.delivered" || event.type === "task.acknowledged") {
    await env.AGENT_DELIVERY.send(event);
  }
  // V7/G2: Enqueue outbound webhooks, A2A push & assignee wakes onto AGENT_DELIVERY (zero waitUntil).
  if (isV7GatewayEnabled(env)) {
    if (event.type === "task.completed" && event.room_id)
      await notifyRoom(env.DB, event.org_id, event.room_id, "completed", event.event_id);
    const eventRoomId =
      typeof event.room_id === "string" && event.room_id.length > 0 ? event.room_id : null;
    if (
      eventRoomId &&
      isUltraFlagEnabled(env, "V10_TIME_TRAVEL_BRANCHING_ENABLED") &&
      (await isSpeculativeBranchRoom(env.DB, event.org_id, eventRoomId))
    ) {
      await recordSpeculativeShadowOutbound(env.DB, event.org_id, eventRoomId, {
        connector: "domain_push",
        action: event.type,
        target: `${event.subject_type}:${event.subject_id}`,
        actor_id: event.actor_id,
        timestamp: event.occurred_at,
        payload: {
          event_id: event.event_id,
          event_type: event.type,
          subject_type: event.subject_type,
          subject_id: event.subject_id,
          payload: event.payload,
        },
      }).catch(() => {});
    } else {
      await enqueueDomainPushJobs(env, event);
    }
  }
  if (
    typeof event.room_id === "string" &&
    event.room_id.length > 0 &&
    (event.type === "task.assigned" || TASK_UPDATE_MCP_EVENT_TYPES.has(event.type))
  ) {
    const mcpEventType = event.type === "task.assigned" ? "task.assigned" : "task.updated";
    await enqueueMcpEventDeliveries(env, {
      orgId: event.org_id,
      roomId: event.room_id,
      eventId: event.event_id,
      eventType: mcpEventType,
      payload: {
        event_id: event.event_id,
        room_id: event.room_id,
        type: event.type,
        actor_type: event.actor_type,
        actor_id: event.actor_id,
        subject_type: event.subject_type,
        subject_id: event.subject_id,
        seq: event.seq,
        occurred_at: event.occurred_at,
        payload: event.payload,
      },
      ...(event.type === "task.assigned" && typeof event.payload.assignee_id === "string"
        ? { targetEmployeeIds: [event.payload.assignee_id] }
        : {}),
    });
  }
  if (
    event.type === "review.recorded" &&
    event.payload.result === "REVISION_REQUIRED" &&
    typeof event.room_id === "string" &&
    event.room_id.length > 0
  ) {
    const task = await env.DB.prepare(
      `SELECT a.task_id, t.assignee_id
       FROM artifacts a
       JOIN tasks t ON t.org_id = a.org_id AND t.id = a.task_id
       WHERE a.org_id = ? AND a.id = ? LIMIT 1`,
    )
      .bind(event.org_id, event.subject_id)
      .first<{ task_id: string; assignee_id: string | null }>();
    if (task?.assignee_id) {
      await enqueueMcpEventDeliveries(env, {
        orgId: event.org_id,
        roomId: event.room_id,
        eventId: event.event_id,
        eventType: "review.requested",
        targetEmployeeIds: [task.assignee_id],
        payload: {
          event_id: event.event_id,
          room_id: event.room_id,
          type: event.type,
          actor_type: event.actor_type,
          actor_id: event.actor_id,
          subject_type: event.subject_type,
          subject_id: event.subject_id,
          task_id: task.task_id,
          assignee_id: task.assignee_id,
          seq: event.seq,
          occurred_at: event.occurred_at,
          payload: event.payload,
        },
      });
    }
  }
  if (event.type === "task.completed" || event.type === "review.recorded") {
    await autoExtractLessonFromEvent(env, event);
  }
  if (isUltraFlagEnabled(env, "W7_METERING_V2_ENABLED")) {
    const isTaskDone = event.type === "task.completed";
    const storageSize =
      event.type === "artifact.version.created" &&
      typeof event.payload.size === "number" &&
      Number.isInteger(event.payload.size) &&
      event.payload.size > 0
        ? event.payload.size
        : 0;
    if (isTaskDone || storageSize > 0) {
      await recordServerUsageMeters(env, event.org_id, {
        ...(isTaskDone ? { tasks_completed: 1 } : {}),
        ...(storageSize > 0 ? { storage_bytes: storageSize } : {}),
      }).catch(() => {});
    }
  }
  if (isUltraFlagEnabled(env, "W5_PUBLIC_API_SDK_ENABLED")) {
    await dispatchW5PublicApiWebhooks(env, event.org_id, event.type, {
      event_id: event.event_id,
      room_id: event.room_id,
      actor_type: event.actor_type,
      actor_id: event.actor_id,
      subject_type: event.subject_type,
      subject_id: event.subject_id,
      seq: event.seq,
      occurred_at: event.occurred_at,
      payload: event.payload,
    });
  }
}

async function consumeDelivery(
  message: Message<unknown>,
  env: EventBindings,
  testEgressProvider?: TrustedEgressProvider & { kind: "test" },
): Promise<void> {
  if (isMcpEventJob(message.body)) {
    await executeMcpEventJob(env, message.body, { egressProvider: testEgressProvider });
    return;
  }
  if (isPushDeliveryJob(message.body)) {
    if (isV7GatewayEnabled(env))
      await executePushDeliveryJob(
        env,
        message.body,
        undefined,
        undefined,
        undefined,
        testEgressProvider,
      );
    return;
  }
  if (isHostedRunnerJob(message.body)) {
    if (isV7GatewayEnabled(env)) await executeHostedRunnerJob(env, message.body);
    return;
  }
  if (isChatBridgeJob(message.body)) {
    if (isV7GatewayEnabled(env)) await executeChatBridgeJob(env, message.body);
    return;
  }
  if (isEmailRoomWakeJob(message.body)) {
    const emailRes = await executeEmailRoomWakeJob(env, message.body);
    if (emailRes.outcome === "stale" || (emailRes.outcome === "failed" && emailRes.retryable)) {
      throw new EventDeliveryError(emailRes.reason ?? "EMAIL_WAKE_RETRY");
    }
    return;
  }
  await bumpEventCounter(env, "agent");
  if (await takeEventFault(env, FAULT_AGENT)) {
    throw new EventDeliveryError("AGENT_DELIVERY_TIMEOUT");
  }
  const event = parseDomainEvent(message.body);
  if (
    !event ||
    (event.type !== "task.delivered" && event.type !== "task.acknowledged") ||
    !event.payload.assignee_id
  ) {
    throw new EventDeliveryError("INVALID_EVENT");
  }
  const task = await env.DB.prepare(
    `SELECT id, objective, creator_id, room_id, state, assignee_id
     FROM tasks WHERE org_id = ? AND id = ?`,
  )
    .bind(event.org_id, event.subject_id)
    .first<{
      id: string;
      objective: string;
      creator_id: string;
      room_id: string | null;
      state: string;
      assignee_id: string | null;
    }>();
  if (!task) {
    throw new EventDeliveryError("DELIVERY_UNAVAILABLE");
  }
  if (event.type === "task.acknowledged") {
    if (task.assignee_id !== event.payload.assignee_id || task.room_id !== event.room_id) {
      return; // A later assignment supersedes this projection.
    }
    if (
      !["ACKNOWLEDGED", "WORKING", "REVIEW", "REVISION", "APPROVED", "COMPLETED"].includes(
        task.state,
      )
    ) {
      return;
    }
    const projected = await withTimeout(
      env.AGENT.getByName(
        `agent:${event.org_id}:${event.payload.assignee_id}`,
      ).applyCanonicalTaskAck({
        orgId: event.org_id,
        employeeId: event.payload.assignee_id,
        taskId: task.id,
        idempotencyKey: event.idempotency_key,
      }),
      DELIVERY_TIMEOUT_MS,
    );
    if (projected.decision === "DENY") throw new EventDeliveryError("DELIVERY_UNAVAILABLE");
    return;
  }
  const body = JSON.stringify({
    task_id: task.id,
    objective: task.objective,
    requested_by: task.creator_id,
  });
  if (body.length > 4000) {
    throw new EventDeliveryError("DELIVERY_DENIED");
  }
  const inbox = await withTimeout(
    env.AGENT.getByName(`agent:${event.org_id}:${event.payload.assignee_id}`).enqueue({
      orgId: event.org_id,
      employeeId: event.payload.assignee_id,
      type: "task",
      taskId: task.id,
      roomId: task.room_id,
      priority: 0,
      body,
      idempotencyKey: event.idempotency_key,
    }),
    DELIVERY_TIMEOUT_MS,
  );
  if (inbox.decision === "DENY") {
    throw new EventDeliveryError("DELIVERY_DENIED");
  }
}

async function consumeDeadLetter(
  message: Message<unknown>,
  env: EventBindings,
  queue: string,
): Promise<void> {
  await bumpEventCounter(env, "dlq");
  if (isPushDeadLetterNotice(message.body)) return;
  if (isTransactionalEmailQueueJob(message.body)) {
    await markTransactionalEmailDeadLetter(env, message.body).catch(() => {});
    const at = new Date().toISOString();
    const attempts = message.attempts >= 1 ? message.attempts : 1;
    // Never write raw recipient email or template variables into dead_letters.
    await insertDeadLetter(
      env,
      queue,
      message.id,
      message.body.outbox_id ?? null,
      message.body.org_id || null,
      attempts,
      at,
    ).catch(async () => {
      await insertDeadLetter(env, queue, message.id, null, null, attempts, at).catch(() => {});
    });
    return;
  }
  if (isDodoCancelRetryJob(message.body)) {
    const at = new Date().toISOString();
    const attempts = message.attempts >= 1 ? message.attempts : 1;
    await insertDeadLetter(
      env,
      queue,
      message.id,
      `dodo_cancel:${message.body.dodo_subscription_id}`.slice(0, 128),
      message.body.org_id || null,
      attempts,
      at,
    ).catch(async () => {
      await insertDeadLetter(env, queue, message.id, null, null, attempts, at).catch(() => {});
    });
    return;
  }
  if (isMcpEventJob(message.body)) {
    const j = message.body;
    await recordPushDeadLetter(
      env,
      {
        orgId: j.org_id,
        jobKind: "agent_push",
        targetId: j.subscription_id,
        eventId: j.event_id,
        eventType: j.event_type,
        attempts: Math.max(j.attempt ?? 1, message.attempts || 1),
        httpStatus: null,
        error: "QUEUE_MAX_RETRIES",
        payload: j,
      },
      false,
    ).catch(() => {});
    return;
  }
  if (isEmailRoomWakeJob(message.body)) {
    const j = message.body;
    await recordPushDeadLetter(
      env,
      {
        orgId: j.org_id,
        jobKind: "chat_bridge",
        targetId: j.channel_id,
        eventId: j.event_id,
        eventType: "v11_email_room_wake",
        attempts: Math.max(j.attempt ?? 1, message.attempts || 1),
        httpStatus: null,
        error: "QUEUE_MAX_RETRIES",
        payload: {
          kind: j.kind,
          org_id: j.org_id,
          room_id: j.room_id,
          channel_id: j.channel_id,
          employee_id: j.employee_id,
          trigger_seq: j.trigger_seq,
          event_id: j.event_id,
        },
      },
      false,
    ).catch(() => {});
    return;
  }
  if (
    isPushDeliveryJob(message.body) ||
    isHostedRunnerJob(message.body) ||
    isChatBridgeJob(message.body)
  ) {
    const j = message.body;
    const isPush = isPushDeliveryJob(j);
    const isBridge = isChatBridgeJob(j);
    await recordPushDeadLetter(
      env,
      {
        orgId: j.org_id,
        jobKind: isPush ? j.job_kind : isBridge ? "chat_bridge" : "hosted_runner",
        targetId: isPush ? j.target_id : isBridge ? j.bridge_id : j.employee_id,
        eventId: isPush ? j.event_id : isBridge ? j.event_id : j.trigger_event_id,
        eventType: isPush ? j.event_type : "room.message.created",
        attempts: Math.max(j.attempt, message.attempts || 1),
        httpStatus: null,
        error: "QUEUE_MAX_RETRIES",
        payload: isBridge ? sanitizeChatBridgeDeadLetterPayload(j) : j,
      },
      false,
    ).catch(() => {});
    return;
  }
  const event = parseDomainEvent(message.body);
  const at = new Date().toISOString();
  const attempts = message.attempts >= 1 ? message.attempts : 1;
  try {
    await insertDeadLetter(
      env,
      queue,
      message.id,
      event?.event_id ?? null,
      event?.org_id ?? null,
      attempts,
      at,
    );
  } catch (error) {
    if (!String(error instanceof Error ? error.message : error).includes("TENANT_MISMATCH")) {
      throw error;
    }
    await insertDeadLetter(env, queue, message.id, event?.event_id ?? null, null, attempts, at);
  }
}

async function insertDomain(env: EventBindings, event: DomainEvent, at: string): Promise<void> {
  const body = JSON.stringify(event);
  await env.DB.prepare(
    `INSERT INTO domain_events (
      event_id, org_id, room_id, type, actor_type, actor_id, subject_type, subject_id, seq,
      correlation_id, causation_id, idempotency_key, occurred_at, body, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id) DO NOTHING`,
  )
    .bind(
      event.event_id,
      event.org_id,
      event.room_id,
      event.type,
      event.actor_type,
      event.actor_id,
      event.subject_type,
      event.subject_id,
      event.seq,
      event.correlation_id,
      event.causation_id,
      event.idempotency_key,
      event.occurred_at,
      body,
      at,
    )
    .run();
}

function auditMetadata(event: DomainEvent): {
  authorizationDecision: string | null;
  policyVersion: number | null;
  beforeDigest: string | null;
  afterDigest: string | null;
} {
  if (
    event.type !== "review.recorded" &&
    event.type !== "approval.granted" &&
    event.type !== "approval.denied"
  ) {
    return {
      authorizationDecision: null,
      policyVersion: null,
      beforeDigest: null,
      afterDigest: null,
    };
  }
  return {
    authorizationDecision: event.payload.decision,
    policyVersion: event.payload.policy_version,
    beforeDigest: event.payload.before_digest,
    afterDigest: event.payload.after_digest,
  };
}

async function insertAudit(env: EventBindings, event: DomainEvent, at: string): Promise<void> {
  const audit = auditMetadata(event);
  await env.DB.prepare(
    `INSERT INTO audit_events (
      event_id, org_id, type, actor_type, actor_id, subject_type, subject_id, seq, occurred_at, recorded_at,
      authorization_decision, policy_version, before_digest, after_digest, correlation_id, causation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(event_id) DO NOTHING`,
  )
    .bind(
      event.event_id,
      event.org_id,
      event.type,
      event.actor_type,
      event.actor_id,
      event.subject_type,
      event.subject_id,
      event.seq,
      event.occurred_at,
      at,
      audit.authorizationDecision,
      audit.policyVersion,
      audit.beforeDigest,
      audit.afterDigest,
      event.correlation_id,
      event.causation_id,
    )
    .run();
}

async function insertDeadLetter(
  env: EventBindings,
  queue: string,
  messageId: string,
  eventId: string | null,
  orgId: string | null,
  attempts: number,
  at: string,
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO dead_letters (
      message_id, queue_name, event_id, org_id, reason, attempts, recorded_at
    ) VALUES (?, ?, ?, ?, 'MAX_RETRIES', ?, ?)
    ON CONFLICT(message_id) DO NOTHING`,
  )
    .bind(messageId, queue, eventId, orgId, attempts, at)
    .run();
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new EventDeliveryError("AGENT_DELIVERY_TIMEOUT"));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

class EventDeliveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventDeliveryError";
  }
}

function noteFailure(queue: string, error: unknown): void {
  if (error instanceof EventDeliveryError) {
    return;
  }
  const name = error instanceof Error ? error.name : "Error";
  const detail = error instanceof Error ? redactSecrets(error.message).slice(0, 200) : "unknown";
  console.error(JSON.stringify({ level: "error", queue, name, detail }));
}
