import { registerKumiroBootstrapRoutes } from "./kumiro-bootstrap-route";
import { accessConfig, verifyApplicationAccess } from "./access-jwt";
import { registerWaitlist } from "./public-waitlist";
import { registerPlatformAdmin, verifyPlatformAdmin } from "./platform-admin";
import {
  bumped,
  clearPlatformControlCache,
  controls,
  digest,
  recordHealth,
} from "./platform-control";
import { sweepRecovery } from "./recovery";
import { sha256Hex, isId } from "@ai-company/domain";
import { Hono, type Context, type Next } from "hono";
import { registerAgentTurnRoutes } from "./agent-turn-workflow";
import { registerArtifactRoutes } from "./artifacts-route";
import { registerGovernanceRoutes } from "./governance-route";
import { registerHumanBootstrapRoutes } from "./human-bootstrap-route";
import { registerStagingBootstrapRoutes } from "./staging-bootstrap-route";
import { handleQueue } from "./events/consumer";
import { resolveHttpPrincipal, resolveHttpPrincipalDetails } from "./http-principal";
import { registerControlPlaneRoutes } from "./control-plane";
import { registerRoomChatRoutes } from "./room-chat-route";
import { registerMcpRoutes } from "./mcp-route";
import { registerWorkflowStartRoutes } from "./workflow-start-route";
import { registerGitHubWebhookRoutes } from "./github-webhook";
import { registerGitHubMergeRoutes } from "./github-merge-route";
import { registerAgentStreamRoutes } from "./agent-stream-route";
import {
  applyCors,
  applyStrictSurfaceHeaders,
  originDecision,
  securityHeaders,
} from "./http-guard";
import { registerBillingRoutes } from "./billing-route";
import { registerOAuthRoutes } from "./oauth-route";
import { registerGatewayTokenRoutes } from "./gateway-auth";
import { purgeExpiredMcpOAuthClients, registerMcpOAuthRoutes } from "./mcp-oauth-route";
import { registerWebhookRoutes } from "./webhooks-route";
import { registerV1RestRoutes } from "./v1-rest-route";
import { registerUnifiedBudgetRoutes } from "./unified-budget";
import {
  handleInboundRoomEmail,
  registerV11EmailRoomRoutes,
  type InboundEmailMessage,
} from "./v11-email-room";
import { registerV11DiscoveryRoutes } from "./v11-discovery";
import { registerV11KnockPairRoutes } from "./v11-knock-pair";
import { registerV11ModerationRoutes } from "./v11-moderation";
import { registerV14AgentMemoryRoutes } from "./v14-agent-memory";
import { registerV14AgentOsRoutes } from "./v14-agent-os";
import { registerV14AmbientRoutes } from "./v14-ambient-classifier";
import { registerA2ARoutes } from "./a2a-route";
import { registerAcpRoutes } from "./acp-route";
import { registerBotAndPlaybookRoutes } from "./bots-playbooks-route";
import { registerEmailOtpRoutes } from "./email-otp-route";
import { runDailySummaries } from "./room-summaries";
import { registerRoomLifecycle, purgeDeletedRooms } from "./room-lifecycle";
import { registerRoomNotifications, dispatchRoomNotifications } from "./room-notifications";
import { registerRoomApprovals } from "./room-approvals";
import { registerRoomTurns } from "./room-turns";
import { registerRoomBudget } from "./room-budget";
import { registerSpecialistRoutes } from "./specialist-routes";
import { registerRoomArtifacts } from "./room-artifacts";
import { registerRoomRoles } from "./room-access";
import { registerRoomBoard } from "./room-board";
import { registerRoomTemplates } from "./room-templates";
import { registerChatBridgeRoutes } from "./chat-bridges";
import { registerHostedRunnerRoutes } from "./hosted-runner";
import { registerHumanMemberRoutes } from "./members-route";
import { registerPushTargetRoutes } from "./push-queue";
import { isV7GatewayEnabled, requireV7Gateway } from "./v7-flag";
import {
  correlationIdFrom,
  recordHttpRequest,
  recordObservabilityBucket,
  routeGroup,
} from "./telemetry";
import {
  assertAgentSeatAvailable,
  checkResourceLimit,
  denialBody,
  enforcementEnabled,
  planLimitResponse,
} from "./entitlements";
import { evaluateAndDispatchW1Alerts, registerW1ObservabilityRoutes } from "./w1-observability";
import { isUltraFlagEnabled } from "./ultra-flags";
import { flushActiveSiemSinks, runPeriodicWatchdogScans } from "./v10-compliance-siem-watchdog";
import { rateLimitMiddleware, registerW1RateLimitRoutes } from "./w1-rate-limit";
import { registerW1AuditRoutes } from "./w1-audit-log";
import { registerW1PrivacyRoutes, runW1PrivacyLifecycleSweep } from "./w1-privacy";
import { registerW1SecurityRoutes } from "./w1-security";
import { registerW2AgentDirectoryRoutes } from "./w2-agent-directory";
import { registerW2McpA2ARoutes } from "./w2-mcp-a2a";
import { registerW2MemorySearchRoutes } from "./w2-memory-search";
import { registerW2DagPlannerRoutes } from "./w2-dag-planner";
import { registerW2CostGuardRoutes } from "./w2-cost-guard";
import { registerW2RiskyApprovalRoutes } from "./w2-risky-approvals";
import { registerW2ScheduleRoutes, runDueRoomSchedules } from "./w2-schedules";
import { registerW2SandboxRoutes } from "./w2-sandbox-adapter";
import { registerW3CrdtCollabRoutes } from "./w3-crdt-collab";
import { registerW3RichArtifactRoutes } from "./w3-rich-artifacts";
import { registerW3ShareExportRoutes } from "./w3-share-export";
import { registerW3ThreadRoutes } from "./w3-threads";
import { registerW4PacksRoutes } from "./w4-packs-engine";
import { registerW5ChatConnectorRoutes } from "./w5-chat-connectors";
import { registerW5MarketplaceRoutes } from "./w5-marketplace";
import { registerW5PublicApiSdkRoutes } from "./w5-public-api-sdk";
import { registerW5ToolConnectorRoutes } from "./w5-tool-connectors";
import { registerW6PwaPushRoutes } from "./w6-pwa-push";
import { registerW7MeteringBillingRoutes } from "./w7-metering-billing";
import {
  enforceW7RoomRbacIfEnabled,
  registerW7TeamEnterpriseGrowthRoutes,
  runDueW7ScheduledAuditExports,
} from "./w7-team-enterprise-growth";
import {
  registerW8StatusEmailRoutes,
  sweepDodoCancelPending,
  sweepExpiredGraceSubscriptions,
  sweepPaymentFailedDunningEmails,
  sweepPlanHistoryRetention,
  sweepTrialExpiringEmails,
} from "./w8-status-emails";

export { AgentDO } from "@ai-company/agent";
export { ArtifactDO } from "@ai-company/artifact";
export { OrganizationDO } from "@ai-company/organization";
export { RoomDO } from "@ai-company/room";
export { TaskDO } from "@ai-company/task";
export { AgentTurnWorkflow } from "./agent-turn-workflow";
export { ProductionTaskWorkflow } from "./production-task-workflow";

type Variables = {
  requestId: string;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

function requestIdFrom(header: string | undefined): string {
  if (header && /^[A-Za-z0-9_-]{8,80}$/.test(header)) {
    return header;
  }
  return `req_${crypto.randomUUID().replaceAll("-", "")}`;
}

function isPublicV1AccessExemptPath(path: string): boolean {
  return (
    path.startsWith("/v1/public/") ||
    path === "/v1/invites/preview" ||
    path === "/v1/status/public" ||
    path === "/v1/changelog/public" ||
    path === "/v1/openapi.json" ||
    path === "/v1/openapi-gpt.json" ||
    path === "/v1/pair/claim" ||
    path === "/v1/pair/status" ||
    path === "/v1/email-channels/verify" ||
    path.startsWith("/v1/shares/")
  );
}

app.use("*", async (c, next) => {
  const requestId = requestIdFrom(c.req.header("x-request-id"));
  c.set("requestId", requestId);
  if (c.req.method === "OPTIONS") {
    c.header("cache-control", "no-store");
    return applyCors(c, originDecision(c));
  }
  const origin = originDecision(c);
  if (origin === "reject") {
    c.header("vary", "Origin", { append: true });
    return c.json(
      {
        error: {
          code: "ORIGIN_REJECTED",
          message: "Origin was rejected.",
          request_id: requestId,
        },
      },
      403,
    );
  }
  if (
    (c.env as Env & { ENV?: string }).ENV === "prod-kumiro" &&
    (/^\/orgs(?:\/|$)/.test(c.req.path) ||
      (/^\/v1(?:\/|$)/.test(c.req.path) && !isPublicV1AccessExemptPath(c.req.path)) ||
      /^\/me(?:\/|$)/.test(c.req.path) ||
      /^\/acp(?:\/|$)/.test(c.req.path) ||
      c.req.path === "/mcp" ||
      c.req.path === "/access/organizations")
  ) {
    // With a console Access application configured, every request needs its JWT. Without one
    // (prod console is public, OAuth login), routes authenticate their own bearer sessions,
    // but only once OAuth is switched on; until then the edge stays closed (A13).
    const cfg = accessConfig(c.env),
      assertion = c.req.header("cf-access-jwt-assertion");
    const oauthOnly = !cfg && (c.env as Env & { OAUTH_ENABLED?: string }).OAUTH_ENABLED === "1";
    if (!oauthOnly && (!cfg || !assertion || !(await verifyApplicationAccess(assertion, cfg)))) {
      if (origin === "match") {
        applyCors(c, origin);
      }
      return c.json(
        { error: { code: "ACCESS_REQUIRED", message: "Valid application access is required." } },
        401,
      );
    }
  }
  const identityPath = /^\/orgs\/(org_[a-f0-9]{32})(?:\/|$)/.exec(c.req.path);
  if (identityPath?.[1]) {
    const flags = await controls(c.env.DB, identityPath[1], c.env);
    const path = c.req.path,
      method = c.req.method;
    if (
      flags.locked ||
      (!flags.signup && method === "POST" && /\/join-codes$/.test(path)) ||
      (!flags.memory && /\/memory(?:\/|$)/.test(path)) ||
      (!flags.dag && /\/(graph|unblock|cancel-subtree)$/.test(path))
    ) {
      if (origin === "match") {
        applyCors(c, origin);
      }
      return c.json(
        {
          error: {
            code: "PLATFORM_POLICY",
            message: "This operation is unavailable.",
            request_id: requestId,
          },
        },
        403,
      );
    }
  }
  const startedAt = Date.now();
  await next();
  if (
    c.req.method !== "GET" &&
    c.req.method !== "HEAD" &&
    (c.req.path === "/admin" || c.req.path.startsWith("/admin/"))
  ) {
    clearPlatformControlCache();
  }
  const durationMs = Math.max(0, Date.now() - startedAt);
  const resStatus = c.res.status;
  const reqMethod = c.req.method;
  const reqPath = c.req.path;
  const correlationId = correlationIdFrom(c.req.header("x-correlation-id"), requestId);
  const tenantId = identityPath?.[1];
  const runTelemetry = async () => {
    const tenantHash = tenantId ? (await sha256Hex(tenantId)).slice(0, 24) : undefined;
    await recordHttpRequest(c.env, {
      requestId,
      correlationId,
      method: reqMethod,
      path: reqPath,
      status: resStatus,
      durationMs,
      orgId: tenantId,
    });
    if (!((reqPath === "/health" || reqPath === "/healthz") && resStatus === 429)) {
      await recordObservabilityBucket(c.env, {
        routeGroup: routeGroup(reqPath),
        status: resStatus,
        durationMs,
        doBusy: resStatus === 503 || resStatus === 423,
        method: reqMethod,
        tenantHash,
      });
    }
  };
  let execCtx: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
  if (isUltraFlagEnabled(c.env, "V9_EDGE_PERF_ENABLED")) {
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = undefined;
    }
  }
  if (execCtx && typeof execCtx.waitUntil === "function") {
    execCtx.waitUntil(
      runTelemetry().catch((err) =>
        console.error(JSON.stringify({ level: "error", scope: "telemetry", error: String(err) })),
      ),
    );
  } else {
    await runTelemetry();
  }
  if (c.res.status !== 101) {
    const contentType = (c.res.headers.get("content-type") ?? "").toLowerCase();
    const contentDisposition = (c.res.headers.get("content-disposition") ?? "")
      .trim()
      .toLowerCase();
    const isAttachment = contentDisposition.startsWith("attachment");
    if (
      isUltraFlagEnabled(c.env, "W1_SECURITY_HARDENING_ENABLED") &&
      contentType.includes("text/html") &&
      !isAttachment
    ) {
      applyStrictSurfaceHeaders(c, "console");
    } else {
      securityHeaders(c);
    }
    const existingCacheControl = (c.res.headers.get("cache-control") ?? "").trim().toLowerCase();
    const isPublicDiscoveryCache =
      c.req.method === "GET" &&
      existingCacheControl === "public, max-age=300" &&
      ((c.req.path === "/skill.md" && !c.req.query("invite")) ||
        c.req.path === "/llms.txt" ||
        c.req.path === "/v1/openapi-gpt.json");
    if (existingCacheControl !== "private, no-store" && !isPublicDiscoveryCache) {
      c.header("cache-control", "no-store");
    }
    c.header("x-request-id", requestId);
    if (origin === "match") {
      applyCors(c, origin);
    }
  }
});

app.use("*", rateLimitMiddleware());

const HEALTH_WINDOW_MS = 10_000;
const HEALTH_FALLBACK_MAX_PER_WINDOW = 40;
const HEALTH_FALLBACK_MAX_KEYS = 1024;
const healthFallbackBuckets = new Map<string, { window: number; count: number }>();

async function isHealthRateLimited(
  c: Context<{ Bindings: Env; Variables: Variables }>,
): Promise<boolean> {
  const rawIp = c.req.header("cf-connecting-ip");
  const ip = rawIp ? rawIp.split(",", 1)[0]?.trim() || "unknown" : "unknown";
  const rl = (
    c.env as Env & {
      RL_IP_BURST_10S?: { limit(options: { key: string }): Promise<{ success: boolean }> };
    }
  ).RL_IP_BURST_10S;
  if (rl && typeof rl.limit === "function") {
    try {
      const outcome = await rl.limit({ key: `health:${ip}` });
      return !outcome.success;
    } catch {
      // Fall through to in-isolate counter if native limiter fails transiently.
    }
  }
  const window = Math.floor(Date.now() / HEALTH_WINDOW_MS);
  const existing = healthFallbackBuckets.get(ip);
  if (!existing || existing.window !== window) {
    if (healthFallbackBuckets.size >= HEALTH_FALLBACK_MAX_KEYS) {
      for (const [k, v] of healthFallbackBuckets) {
        if (v.window !== window) healthFallbackBuckets.delete(k);
        if (healthFallbackBuckets.size < HEALTH_FALLBACK_MAX_KEYS) break;
      }
      if (healthFallbackBuckets.size >= HEALTH_FALLBACK_MAX_KEYS) {
        const oldest = healthFallbackBuckets.keys().next().value;
        if (oldest !== undefined) healthFallbackBuckets.delete(oldest);
      }
    }
    healthFallbackBuckets.set(ip, { window, count: 1 });
    return false;
  }
  existing.count += 1;
  return existing.count > HEALTH_FALLBACK_MAX_PER_WINDOW;
}

async function handleHealth(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  service: "ai-company-os-api" | "kumiro-api",
): Promise<Response> {
  if (await isHealthRateLimited(c)) {
    c.header("retry-after", "10");
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many health requests.",
          request_id: c.get("requestId"),
        },
      },
      429,
    );
  }
  await c.env.DB.prepare("SELECT 1 AS ok").first();
  return c.json({ status: "ok", service });
}

app.get("/health", (c) => handleHealth(c, "ai-company-os-api"));

app.get("/healthz", (c) => handleHealth(c, "kumiro-api"));

app.get("/orgs/:orgId/rooms/:roomId/socket", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return c.json(
      {
        error: {
          code: "NOT_FOUND",
          message: "Room was not found.",
          request_id: requestId,
        },
      },
      404,
    );
  }
  if (
    isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED") &&
    (c.req.header("authorization") || c.req.header("cookie"))
  ) {
    const principal = await resolveHttpPrincipal(
      c.env,
      orgId,
      c.req.header("authorization"),
      c.req.header("x-employee-id"),
      "room.read",
      {
        cookieHeader: c.req.header("cookie"),
        method: c.req.method,
        csrfHeader: c.req.header("x-csrf-token"),
        request: c.req.raw,
      },
    );
    if (principal.decision === "ALLOW" && principal.actorType === "human" && principal.actorId) {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        orgId,
        principal.actorId,
        roomId,
        "room.read",
      );
      if (!w7Rbac.allow) {
        return c.json(
          {
            error: {
              code: w7Rbac.reason,
              message: "Room socket access was rejected.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    }
  }
  if ((c.req.header("Upgrade") ?? "").toLowerCase() !== "websocket") {
    return c.json(
      {
        error: {
          code: "UPGRADE_REQUIRED",
          message: "WebSocket upgrade is required.",
          request_id: requestId,
        },
      },
      426,
    );
  }
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "ws", 60)) {
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many socket requests.",
          request_id: requestId,
        },
      },
      429,
    );
  }
  const roomExists = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
  )
    .bind(orgId, roomId)
    .first<{ ok: number }>();
  if (!roomExists) {
    return c.json(notFoundBody(requestId, "Room was not found."), 404);
  }
  const stub = c.env.ROOM.getByName(`room:${orgId}:${roomId}`);
  return stub.fetch(c.req.raw);
});

app.post("/orgs/:orgId/rooms/:roomId/socket-ticket", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return c.json(notFoundBody(requestId, "Room was not found."), 404);
  }
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "ws_ticket", 60)) {
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many socket ticket requests.",
          request_id: requestId,
        },
      },
      429,
    );
  }
  const principal = await resolveHttpPrincipalDetails(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: "POST",
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    const status =
      principal.reason === "TENANT_BOUNDARY"
        ? 404
        : principal.reason === "TOTP_REQUIRED" ||
            principal.reason === "CSRF_INVALID" ||
            principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
            principal.reason === "SCOPE_ATTENUATED_DENIED"
          ? 403
          : 401;
    return c.json(
      {
        error: {
          code: principal.reason || "SESSION_INVALID",
          message: "Human session is required.",
          request_id: requestId,
        },
      },
      status,
    );
  }
  const sessionId = principal.tokenRecordId;
  if (!sessionId || (!isId(sessionId, "ses") && !/^[0-9a-f]{64}$/.test(sessionId))) {
    return c.json(
      {
        error: {
          code: "SESSION_INVALID",
          message: "Interactive human session is required.",
          request_id: requestId,
        },
      },
      403,
    );
  }
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      principal.actorId,
      roomId,
      "room.read",
    );
    if (!w7Rbac.allow) {
      return c.json(
        {
          error: {
            code: w7Rbac.reason,
            message: "Room socket access was rejected.",
            request_id: requestId,
          },
        },
        403,
      );
    }
  }
  const roomExists = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM rooms WHERE org_id = ? AND id = ? AND status = 'active'`,
  )
    .bind(orgId, roomId)
    .first<{ ok: number }>();
  if (!roomExists) {
    return c.json(notFoundBody(requestId, "Room was not found."), 404);
  }
  const stub = c.env.ROOM.getByName(`room:${orgId}:${roomId}`);
  const issued = await stub.issueHumanSocketTicket({
    orgId,
    userId: principal.actorId,
    sessionId,
    sessionExpiresAtMs: principal.sessionExpiresAtMs ?? Date.now() + 3_600_000,
  });
  if (!issued) {
    return c.json(
      {
        error: {
          code: "ROOM_ACCESS_DENIED",
          message: "Room socket access was rejected.",
          request_id: requestId,
        },
      },
      403,
    );
  }
  c.header("cache-control", "no-store");
  return c.json({ ticket: issued.ticket, expires_at: issued.expiresAt }, 200);
});

app.get("/orgs/:orgId/rooms/:roomId/snapshot", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return c.json(notFoundBody(requestId, "Room was not found."), 404);
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "room.read",
    {
      cookieHeader: c.req.header("cookie"),
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
    const status =
      principal.reason === "TENANT_BOUNDARY"
        ? 404
        : principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
            principal.reason === "SCOPE_ATTENUATED_DENIED" ||
            principal.reason === "NO_SCOPE" ||
            principal.reason === "SUSPENDED_AGENT_DENY" ||
            principal.reason === "CSRF_INVALID"
          ? 403
          : 401;
    return c.json(
      {
        error: {
          code: principal.reason === "SESSION_INVALID" ? "SESSION_INVALID" : principal.reason,
          message: status === 403 ? "Room snapshot was rejected." : "A valid session is required.",
          request_id: requestId,
        },
      },
      status,
    );
  }
  if (principal.actorType === "human") {
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      orgId,
      principal.actorId,
      roomId,
      "room.read",
    );
    if (!w7Rbac.allow) {
      return c.json(
        {
          error: {
            code: w7Rbac.reason,
            message: "Room snapshot was rejected.",
            request_id: requestId,
          },
        },
        403,
      );
    }
  }
  const snapshot = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).snapshot({
    orgId,
    roomId,
    actorType: principal.actorType,
    actorId: principal.actorId,
  });
  if (snapshot.decision === "DENY") {
    return c.json(
      {
        error: {
          code: snapshot.reason,
          message: "Room snapshot was rejected.",
          request_id: requestId,
        },
      },
      snapshot.reason === "TENANT_BOUNDARY" ? 404 : 403,
    );
  }
  return c.json({
    room_id: snapshot.roomId,
    head_seq: snapshot.headSeq,
    room: snapshot.room,
    members: snapshot.members.map((m) => ({ employee_id: m.employeeId, joined_at: m.joinedAt })),
    presence: snapshot.presence.map((p) => ({
      employee_id: p.employeeId,
      state: p.state,
      ...(p.lastHeartbeatAt !== undefined ? { last_heartbeat_at: p.lastHeartbeatAt } : {}),
      ...(p.activeWorkCount !== undefined ? { active_work_count: p.activeWorkCount } : {}),
      ...(p.deliveryMode !== undefined ? { delivery_mode: p.deliveryMode } : {}),
    })),
    deliveries: (snapshot.deliveries ?? []).map((d) => ({
      seq: d.seq,
      event_id: d.eventId,
      employee_id: d.employeeId,
      status: d.status,
      detail: d.detail,
      sla_deadline_at: d.slaDeadlineAt,
      sla_breached_at: d.slaBreachedAt,
      reassigned_to: d.reassignedTo,
      updated_at: d.updatedAt,
    })),
    tasks: snapshot.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      state: t.state,
      assignee_id: t.assigneeId,
      updated_at: t.updatedAt,
    })),
    artifacts: snapshot.artifacts.map((a) => ({
      id: a.id,
      task_id: a.taskId,
      canonical_version: a.canonicalVersion,
      updated_at: a.updatedAt,
    })),
  });
});

app.post("/orgs/:orgId/rooms/:roomId/controls", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  const roomId = c.req.param("roomId");
  if (!isId(orgId, "org") || !isId(roomId, "room")) {
    return c.json(notFoundBody(requestId, "Room was not found."), 404);
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    c.req.header("authorization"),
    c.req.header("x-employee-id"),
    "agent.remove",
    { request: c.req.raw },
  );
  if (principal.decision !== "ALLOW" || !principal.actorId || !principal.actorType) {
    const status =
      principal.reason === "TENANT_BOUNDARY"
        ? 404
        : principal.reason === "NO_SCOPE" ||
            principal.reason === "SUSPENDED_AGENT_DENY" ||
            principal.reason === "CSRF_INVALID" ||
            principal.reason === "TOKEN_ROOM_SCOPE_MISMATCH" ||
            principal.reason === "SCOPE_ATTENUATED_DENIED"
          ? 403
          : 401;
    return c.json(
      {
        error: {
          code: principal.reason === "SESSION_INVALID" ? "SESSION_INVALID" : principal.reason,
          message: "A valid human session is required.",
          request_id: requestId,
        },
      },
      status,
    );
  }
  if (principal.actorType !== "human") {
    return c.json(
      {
        error: {
          code: "NO_PERMISSION",
          message: "Room controls are restricted to human operators.",
          request_id: requestId,
        },
      },
      403,
    );
  }
  const w7ControlRbac = await enforceW7RoomRbacIfEnabled(
    c.env,
    orgId,
    principal.actorId,
    roomId,
    "agent.remove",
  );
  if (!w7ControlRbac.allow) {
    return c.json(
      {
        error: {
          code: w7ControlRbac.reason,
          message: "Room control was rejected.",
          request_id: requestId,
        },
      },
      403,
    );
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Control request body is not valid.",
          request_id: requestId,
        },
      },
      400,
    );
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Control request body is not valid.",
          request_id: requestId,
        },
      },
      400,
    );
  }
  const record = body as Record<string, unknown>;
  const action = record.action;
  if (
    action !== "pause" &&
    action !== "resume" &&
    action !== "mute_agent" &&
    action !== "unmute_agent" &&
    action !== "kick_agent"
  ) {
    return c.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "Control action is not valid.",
          request_id: requestId,
        },
      },
      400,
    );
  }
  const employeeId =
    record.employee_id === undefined || record.employee_id === null
      ? null
      : typeof record.employee_id === "string"
        ? record.employee_id
        : undefined;
  if (employeeId === undefined) {
    return c.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "employee_id must be a string.",
          request_id: requestId,
        },
      },
      400,
    );
  }
  const reason =
    record.reason === undefined || record.reason === null
      ? null
      : typeof record.reason === "string"
        ? record.reason
        : undefined;
  if (reason === undefined) {
    return c.json(
      {
        error: {
          code: "INVALID_INPUT",
          message: "reason must be a string.",
          request_id: requestId,
        },
      },
      400,
    );
  }
  const result = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).applyControl({
    orgId,
    roomId,
    actorType: "human",
    actorId: principal.actorId,
    action,
    employeeId,
    reason,
  });
  if (result.decision === "DENY") {
    const status =
      result.reason === "INVALID_INPUT" ? 400 : result.reason === "TENANT_BOUNDARY" ? 404 : 403;
    return c.json(
      {
        error: {
          code: result.reason,
          message: "Room control was rejected.",
          request_id: requestId,
        },
      },
      status,
    );
  }
  return c.json({
    ok: true,
    action,
    room_state: result.roomState,
    seq: result.seq,
    event_id: result.event?.event_id ?? null,
  });
});

app.post("/orgs/:orgId/join", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return c.json(notFoundBody(requestId, "Organization was not found."), 404);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json(invalidBody(requestId), 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return c.json(invalidBody(requestId), 400);
  }
  const record = body as Record<string, unknown>;
  const employeeId = record.employee_id;
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "join", 20)) {
    return c.json(
      { error: { code: "THROTTLED", message: "Join was rejected.", request_id: requestId } },
      429,
    );
  }
  const code = record.code;
  if (typeof employeeId !== "string" || !isId(employeeId, "emp")) {
    return c.json(notFoundBody(requestId, "Employee was not found."), 404);
  }
  if (typeof code !== "string" || !/^[0-9a-f]{64}$/.test(code)) {
    return c.json(invalidBody(requestId), 400);
  }
  const matchingCode = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM join_codes WHERE org_id = ? AND employee_id = ? AND code_hash = ?`,
  )
    .bind(orgId, employeeId, await sha256Hex(code))
    .first<{ ok: number }>();
  if (matchingCode) {
    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      if (await isIndexOrgAbuseLocked(c.env.DB, orgId)) {
        return c.json(
          {
            error: {
              code: "ORG_ABUSE_LOCKED",
              message: "Organization billing is locked for abuse.",
              request_id: requestId,
            },
          },
          403,
        );
      }
      const agentLimit = await assertAgentSeatAvailable(c.env, orgId, {
        excludeEmployeeId: employeeId,
      });
      if (agentLimit) return planLimitResponse(c, agentLimit);
    } else {
      const agentLimit = await checkResourceLimit(c.env, orgId, "agents", {
        excludeEmployeeId: employeeId,
      });
      if (agentLimit) return c.json(denialBody(requestId, agentLimit), 402);
    }
  }
  const result = await c.env.AGENT.getByName(`agent:${orgId}:${employeeId}`).redeem({
    orgId,
    employeeId,
    code,
  });
  if (result.decision === "ALLOW") {
    return c.json({
      session_id: result.sessionId,
      expires_at: result.expiresAt,
      token: result.token,
    });
  }
  const status =
    result.reason === "THROTTLED" ? 429 : result.reason === "TENANT_BOUNDARY" ? 404 : 403;
  return c.json(
    {
      error: {
        code: result.reason,
        message: "Join was rejected.",
        request_id: requestId,
      },
    },
    status,
  );
});

app.post("/join", async (c) => {
  const requestId = c.get("requestId");
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "join", 20)) {
    return c.json(
      {
        error: { code: "THROTTLED", message: "Join was rejected.", request_id: requestId },
      },
      429,
    );
  }
  const code = await joinCodeFromBody(c);
  if (!code) {
    return c.json(invalidBody(requestId), 400);
  }
  return redeemJoin(c, code);
});

app.post("/j/:token", async (c) => {
  const requestId = c.get("requestId");
  if (isUltraFlagEnabled(c.env, "V11_KNOCK_PAIR_ENABLED")) {
    return c.json(
      {
        error: {
          code: "DEPRECATED_ENDPOINT",
          message: "Path-embedded join tokens are disabled. Use POST /join with a JSON body.",
          request_id: requestId,
        },
      },
      410,
    );
  }
  c.header("deprecation", "true");
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "join", 20)) {
    return c.json(
      { error: { code: "THROTTLED", message: "Join was rejected.", request_id: requestId } },
      429,
    );
  }
  const token = c.req.param("token");
  if (!/^[0-9a-f]{64}$/.test(token)) {
    return c.json(notFoundBody(requestId, "Join was not found."), 404);
  }
  const join = await c.env.DB.prepare(
    `SELECT org_id, employee_id FROM join_codes WHERE code_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<{ org_id: string; employee_id: string }>();
  if (!join) return c.json(notFoundBody(requestId, "Join was not found."), 404);
  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    if (await isIndexOrgAbuseLocked(c.env.DB, join.org_id)) {
      return c.json(
        {
          error: {
            code: "ORG_ABUSE_LOCKED",
            message: "Organization billing is locked for abuse.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    const agentLimit = await assertAgentSeatAvailable(c.env, join.org_id, {
      excludeEmployeeId: join.employee_id,
    });
    if (agentLimit) return planLimitResponse(c, agentLimit);
  } else {
    const agentLimit = await checkResourceLimit(c.env, join.org_id, "agents", {
      excludeEmployeeId: join.employee_id,
    });
    if (agentLimit) return c.json(denialBody(requestId, agentLimit), 402);
  }
  const result = await c.env.AGENT.getByName(`agent:${join.org_id}:${join.employee_id}`).redeem({
    orgId: join.org_id,
    employeeId: join.employee_id,
    code: token,
  });
  if (result.decision === "DENY") {
    return c.json(
      { error: { code: result.reason, message: "Join was rejected.", request_id: requestId } },
      result.reason === "THROTTLED" ? 429 : 403,
    );
  }
  c.header("cache-control", "no-store");
  return c.json({
    session_id: result.sessionId,
    token: result.token,
    expires_at: result.expiresAt,
  });
});

app.get("/orgs/:orgId/agents/:employeeId/socket", async (c) => {
  const requestId = c.get("requestId");
  const orgId = c.req.param("orgId");
  const employeeId = c.req.param("employeeId");
  if (!isId(orgId, "org") || !isId(employeeId, "emp")) {
    return c.json(notFoundBody(requestId, "Employee was not found."), 404);
  }
  if ((c.req.header("Upgrade") ?? "").toLowerCase() !== "websocket") {
    return c.json(
      {
        error: {
          code: "UPGRADE_REQUIRED",
          message: "WebSocket upgrade is required.",
          request_id: requestId,
        },
      },
      426,
    );
  }
  if (await rateLimitedByIp(c.env.DB, c.req.header("cf-connecting-ip"), "ws", 60)) {
    return c.json(
      {
        error: {
          code: "RATE_LIMITED",
          message: "Too many socket requests.",
          request_id: requestId,
        },
      },
      429,
    );
  }
  const empExists = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
  )
    .bind(orgId, employeeId)
    .first<{ ok: number }>();
  if (!empExists) {
    return c.json(notFoundBody(requestId, "Employee was not found."), 404);
  }
  const stub = c.env.AGENT.getByName(`agent:${orgId}:${employeeId}`);
  return stub.fetch(c.req.raw);
});

const requirePlatformAdminMiddleware = async (
  c: Context<{ Bindings: Env; Variables: Variables }>,
  next: Next,
) => {
  if (c.req.method === "OPTIONS") return next();
  try {
    const admin = await verifyPlatformAdmin(c);
    if (!admin) {
      return Response.json(
        { error: "Access denied" },
        {
          status: 403,
          headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        },
      );
    }
  } catch {
    return Response.json(
      { error: "Operations unavailable" },
      {
        status: 503,
        headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      },
    );
  }
  return next();
};

// H2: Register /admin/bootstrap/first-owner before /admin/* middleware. The route independently
// verifies the ADMIN_ACCESS_AUD JWT and requires an empty platform_admins table.
registerKumiroBootstrapRoutes(app);

app.use("/admin", requirePlatformAdminMiddleware);
app.use("/admin/*", requirePlatformAdminMiddleware);

registerWaitlist(app);
registerW1ObservabilityRoutes(app);
registerW1RateLimitRoutes(app);
registerW7TeamEnterpriseGrowthRoutes(app);
registerW8StatusEmailRoutes(app);
registerPlatformAdmin(app);
registerArtifactRoutes(app);
registerGovernanceRoutes(app);
registerHumanBootstrapRoutes(app);
registerWorkflowStartRoutes(app);
registerStagingBootstrapRoutes(app);
registerControlPlaneRoutes(app);
registerRoomChatRoutes(app);
registerGitHubWebhookRoutes(app);
registerGitHubMergeRoutes(app);
registerAgentStreamRoutes(app);
registerMcpRoutes(app);
registerBillingRoutes(app);
registerOAuthRoutes(app);
// H2: Gate all V7 gateway routes behind V7_GATEWAY_ENABLED (default OFF; prod = "0", staging = "1").
// W2/W3/W5/W7 own specific `/v1/*` routes outside V7_GATEWAY_ENABLED.
function isW5PublicApiV1Path(path: string): boolean {
  return (
    path === "/v1/openapi.json" ||
    path === "/v1/openapi-gpt.json" ||
    path === "/v1/status" ||
    path === "/v1/me" ||
    path === "/v1/rooms" ||
    /^\/v1\/rooms\/[^/]+\/messages$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/tasks$/.test(path) ||
    path === "/v1/webhooks" ||
    path.startsWith("/v1/webhooks/")
  );
}

function isV10ProtocolMeshV1Path(path: string): boolean {
  return (
    path === "/v1/openapi.json" ||
    path === "/v1/me" ||
    path === "/v1/rooms" ||
    /^\/v1\/rooms\/[^/]+\/(?:messages|activity|elicitations|worktrees|evals|replays)$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/elicitations\/[^/]+$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/worktrees\/[^/]+\/logs$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/evals\/run$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/traces\/(?:spans|[^/]+\/flamegraph)$/.test(path) ||
    /^\/v1\/rooms\/[^/]+\/memory\/search$/.test(path) ||
    /^\/v1\/tasks\/[^/]+\/ephemeral-token$/.test(path) ||
    path.startsWith("/v1/a2a/") ||
    path.startsWith("/v1/acp/") ||
    path.startsWith("/v1/finops/") ||
    path.startsWith("/v1/policies/") ||
    path.startsWith("/v1/replays/") ||
    path === "/v1/mcp/routers" ||
    path.startsWith("/v1/mcp/routers/")
  );
}

function isUltraOwnedV1Path(path: string, env: Env): boolean {
  return (
    path.startsWith("/v1/approvals/callbacks/") ||
    path.startsWith("/v1/shares/") ||
    /^\/v1\/rooms\/[^/]+\/a2a$/.test(path) ||
    path.startsWith("/v1/connectors/") ||
    path === "/v1/status/public" ||
    path === "/v1/changelog/public" ||
    (isUltraFlagEnabled(env, "W5_PUBLIC_API_SDK_ENABLED") && isW5PublicApiV1Path(path)) ||
    path.startsWith("/v1/scim/") ||
    path.startsWith("/v1/enterprise/") ||
    path === "/v1/public/contact-sales" ||
    path.startsWith("/v1/invites/") ||
    /^\/v1\/orgs\/[^/]+\/(?:members|invites)(?:\/|$)/.test(path) ||
    path.startsWith("/v1/analytics/") ||
    path.startsWith("/v1/public/replays/") ||
    path.startsWith("/v1/linear/") ||
    path.startsWith("/v1/figma/") ||
    (isUltraFlagEnabled(env, "V10_LIVE_DOMAIN_WORKFLOWS_ENABLED") &&
      path.startsWith("/v1/commerce/")) ||
    (isUltraFlagEnabled(env, "V10_PROTOCOL_MESH_ENABLED") && isV10ProtocolMeshV1Path(path)) ||
    (isUltraFlagEnabled(env, "V11_KNOCK_PAIR_ENABLED") &&
      (path === "/v1/pair/claim" ||
        path === "/v1/pair/status" ||
        path === "/v1/openapi-gpt.json")) ||
    ((isUltraFlagEnabled(env, "V11_EMAIL_ROOM_BRIDGE_ENABLED") ||
      isUltraFlagEnabled(env, "EMAIL_TO_ROOM_ENABLED")) &&
      path === "/v1/email-channels/verify")
  );
}

for (const tokenPattern of ["/orgs/:orgId/tokens", "/orgs/:orgId/tokens/*"]) {
  app.use(tokenPattern, async (c, next) => {
    if (
      isV7GatewayEnabled(c.env) ||
      isUltraFlagEnabled(c.env, "W5_PUBLIC_API_SDK_ENABLED") ||
      isUltraFlagEnabled(c.env, "V10_PROTOCOL_MESH_ENABLED")
    ) {
      return next();
    }
    return requireV7Gateway(c, next);
  });
}

for (const pattern of [
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/mcp/*",
  "/acp/*",
  "/orgs/:orgId/webhooks",
  "/orgs/:orgId/webhooks/*",
  "/orgs/:orgId/inbound-hooks",
  "/orgs/:orgId/inbound-hooks/*",
  "/orgs/:orgId/agents/:employeeId/push-targets",
  "/orgs/:orgId/agents/:employeeId/push-targets/*",
  "/orgs/:orgId/agents/:employeeId/runner",
  "/orgs/:orgId/agents/:employeeId/runner/*",
  "/orgs/:orgId/push-dead-letters",
  "/orgs/:orgId/push-dead-letters/*",
  "/orgs/:orgId/rooms/:roomId/ops/*",
  "/orgs/:orgId/room-templates/:template",
  "/orgs/:orgId/rooms/:roomId/chat-bridges",
  "/orgs/:orgId/rooms/:roomId/chat-bridges/*",
  "/v1/bridges/*",
  "/orgs/:orgId/a2a",
  "/orgs/:orgId/acp",
  "/orgs/:orgId/agents/:employeeId/.well-known/agent-card.json",
]) {
  app.use(pattern, requireV7Gateway);
}
app.use("/v1/*", async (c, next) => {
  if (isUltraOwnedV1Path(c.req.path, c.env)) return next();
  return requireV7Gateway(c, next);
});

registerGatewayTokenRoutes(app);
registerW1AuditRoutes(app);
registerW1PrivacyRoutes(app);
registerW1SecurityRoutes(app);
registerMcpOAuthRoutes(app);
registerWebhookRoutes(app);
registerV1RestRoutes(app);
registerV11DiscoveryRoutes(app);
registerV11KnockPairRoutes(app);
registerV11ModerationRoutes(app);
registerV11EmailRoomRoutes(app);
registerUnifiedBudgetRoutes(app);
registerAgentTurnRoutes(app);
registerA2ARoutes(app);
registerAcpRoutes(app);
registerBotAndPlaybookRoutes(app);
registerEmailOtpRoutes(app);
registerHumanMemberRoutes(app);
registerPushTargetRoutes(app);
registerHostedRunnerRoutes(app);
registerChatBridgeRoutes(app);
registerRoomRoles(app);
registerRoomArtifacts(app);
registerSpecialistRoutes(app);
registerRoomApprovals(app);
registerRoomBudget(app);
registerRoomTurns(app);
registerV14AgentOsRoutes(app);
registerV14AmbientRoutes(app);
registerV14AgentMemoryRoutes(app);
registerRoomNotifications(app);
registerRoomLifecycle(app);
registerRoomBoard(app);
registerRoomTemplates(app);
registerW2AgentDirectoryRoutes(app);
registerW2McpA2ARoutes(app);
registerW2MemorySearchRoutes(app);
registerW2DagPlannerRoutes(app);
registerW2CostGuardRoutes(app);
registerW2RiskyApprovalRoutes(app);
registerW2ScheduleRoutes(app);
registerW2SandboxRoutes(app);
registerW3CrdtCollabRoutes(app);
registerW3RichArtifactRoutes(app);
registerW3ThreadRoutes(app);
registerW3ShareExportRoutes(app);
registerW6PwaPushRoutes(app);
registerW4PacksRoutes(app);
registerW5ChatConnectorRoutes(app);
registerW5ToolConnectorRoutes(app);
registerW5PublicApiSdkRoutes(app);
registerW5MarketplaceRoutes(app);
registerW7MeteringBillingRoutes(app);

app.notFound((c) =>
  c.json(
    {
      error: {
        code: "NOT_FOUND",
        message: "Route was not found.",
        request_id: c.get("requestId"),
      },
    },
    404,
  ),
);

app.onError((error, c) => {
  let execCtx: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
  try {
    execCtx = c.executionCtx;
  } catch {
    execCtx = undefined;
  }
  if (execCtx && typeof execCtx.waitUntil === "function" && c.env?.DB) {
    execCtx.waitUntil(recordHealth(c.env.DB, "api_errors").catch(() => {}));
  }
  const requestId = c.get("requestId") ?? requestIdFrom(undefined);
  console.log(
    JSON.stringify({
      level: "error",
      requestId,
      name: error.name,
    }),
  );
  return c.json(
    {
      error: {
        code: "INTERNAL",
        message: "Request failed.",
        request_id: requestId,
      },
    },
    500,
  );
});

function notFoundBody(requestId: string, message: string) {
  return {
    error: {
      code: "NOT_FOUND",
      message,
      request_id: requestId,
    },
  };
}

function invalidBody(requestId: string) {
  return {
    error: {
      code: "INVALID_INPUT",
      message: "Join request is not valid.",
      request_id: requestId,
    },
  };
}

async function rateLimitedByIp(
  db: D1Database,
  cfIp: string | undefined,
  prefix: string,
  cap: number,
): Promise<boolean> {
  if (!cfIp) return false;
  const ip = cfIp.split(",", 1)[0]?.trim() || "unknown";
  return bumped(db, `${prefix}:${await digest(`${prefix}:${ip}`)}`, cap, 1);
}

async function joinCodeFromBody(c: {
  req: { header: (name: string) => string | undefined; text: () => Promise<string> };
}): Promise<string | null> {
  const declared = c.req.header("content-length");
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > 256)) {
    return null;
  }
  let text: string;
  try {
    text = await c.req.text();
  } catch {
    return null;
  }
  if (text.length > 256) {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || typeof record.code !== "string") {
    return null;
  }
  return /^[0-9a-f]{64}$/.test(record.code) ? record.code : null;
}

async function redeemJoin(
  c: {
    env: Env;
    get: (key: "requestId") => string;
    json: (body: unknown, status?: number) => Response;
    header: (name: string, value: string) => void;
    req: { param: (name: string) => string };
  },
  token: string,
): Promise<Response> {
  const requestId = c.get("requestId");
  const join = await c.env.DB.prepare(
    `SELECT org_id, employee_id FROM join_codes WHERE code_hash = ?`,
  )
    .bind(await sha256Hex(token))
    .first<{ org_id: string; employee_id: string }>();
  if (!join) {
    return c.json(notFoundBody(requestId, "Join was not found."), 404);
  }
  if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
    if (await isIndexOrgAbuseLocked(c.env.DB, join.org_id)) {
      return c.json(
        {
          error: {
            code: "ORG_ABUSE_LOCKED",
            message: "Organization billing is locked for abuse.",
            request_id: requestId,
          },
        },
        403,
      );
    }
    const agentLimit = await assertAgentSeatAvailable(c.env, join.org_id, {
      excludeEmployeeId: join.employee_id,
    });
    if (agentLimit) return planLimitResponse(c, agentLimit);
  } else {
    const agentLimit = await checkResourceLimit(c.env, join.org_id, "agents", {
      excludeEmployeeId: join.employee_id,
    });
    if (agentLimit) return c.json(denialBody(requestId, agentLimit), 402);
  }
  const result = await c.env.AGENT.getByName(`agent:${join.org_id}:${join.employee_id}`).redeem({
    orgId: join.org_id,
    employeeId: join.employee_id,
    code: token,
  });
  if (result.decision === "DENY") {
    return c.json(
      { error: { code: result.reason, message: "Join was rejected.", request_id: requestId } },
      result.reason === "THROTTLED" ? 429 : 403,
    );
  }
  c.header("cache-control", "no-store");
  return c.json({
    org_id: join.org_id,
    employee_id: join.employee_id,
    session_id: result.sessionId,
    token: result.token,
    expires_at: result.expiresAt,
  });
}

export default {
  scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(sweepRecovery(env, event.scheduledTime));
    if (isV7GatewayEnabled(env)) {
      ctx.waitUntil(dispatchRoomNotifications(env, event.scheduledTime));
      ctx.waitUntil(purgeDeletedRooms(env, event.scheduledTime));
      ctx.waitUntil(
        purgeExpiredMcpOAuthClients(env, event.scheduledTime).catch((err) =>
          console.error(
            JSON.stringify({
              level: "error",
              scope: "purge_expired_mcp_oauth_clients",
              error: String(err),
            }),
          ),
        ),
      );
      ctx.waitUntil(runDailySummaries(env, event.scheduledTime));
    }
    if (isUltraFlagEnabled(env, "W1_OBSERVABILITY_ADMIN_ENABLED")) {
      ctx.waitUntil(evaluateAndDispatchW1Alerts(env, event.scheduledTime));
    }
    if (isUltraFlagEnabled(env, "W1_PRIVACY_LIFECYCLE_ENABLED")) {
      ctx.waitUntil(runW1PrivacyLifecycleSweep(env, event.scheduledTime));
    }
    if (isUltraFlagEnabled(env, "W2_SCHEDULES_ENABLED")) {
      ctx.waitUntil(runDueRoomSchedules(env, event.scheduledTime));
    }
    if (isUltraFlagEnabled(env, "W7_ENTERPRISE_ENABLED")) {
      ctx.waitUntil(runDueW7ScheduledAuditExports(env, event.scheduledTime));
    }
    if (isUltraFlagEnabled(env, "V10_COMPLIANCE_SIEM_WATCHDOG_ENABLED")) {
      ctx.waitUntil(flushActiveSiemSinks(env).catch(() => {}));
      ctx.waitUntil(runPeriodicWatchdogScans(env).catch(() => {}));
    }
    const logCronError = (scope: string, err: unknown) =>
      console.error(
        JSON.stringify({
          level: "error",
          scope,
          error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        }),
      );
    const billingEnabled = isUltraFlagEnabled(env, "BILLING_ENABLED");
    const emailsEnabled = isUltraFlagEnabled(env, "W8_SYSTEM_EMAILS_ENABLED");
    if (billingEnabled && emailsEnabled) {
      ctx.waitUntil(
        sweepTrialExpiringEmails(env, event.scheduledTime).catch((err) =>
          logCronError("v12_trial_expiring_emails", err),
        ),
      );
      ctx.waitUntil(
        sweepPaymentFailedDunningEmails(env, event.scheduledTime).catch((err) =>
          logCronError("v12_dunning_emails", err),
        ),
      );
    }
    if (billingEnabled) {
      ctx.waitUntil(
        sweepExpiredGraceSubscriptions(env, event.scheduledTime).catch((err) =>
          logCronError("v12_grace_expiry_downgrade", err),
        ),
      );
      ctx.waitUntil(
        sweepDodoCancelPending(env).catch((err) => logCronError("v12_dodo_cancel_pending", err)),
      );
    }
    if (enforcementEnabled(env)) {
      ctx.waitUntil(
        sweepPlanHistoryRetention(env, event.scheduledTime).catch((err) =>
          logCronError("v12_history_retention", err),
        ),
      );
    }
  },
  fetch: app.fetch.bind(app),
  queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext) {
    return handleQueue(batch, env, ctx);
  },
  async email(message: InboundEmailMessage, env: Env) {
    await handleInboundRoomEmail(message, env);
  },
};

async function isIndexOrgAbuseLocked(db: D1Database, orgId: string): Promise<boolean> {
  const mod: Record<string, unknown> = await import("./w7-team-enterprise-growth");
  const helper = mod["isOrgAbuseLocked"];
  if (typeof helper === "function") {
    return (helper as (db: D1Database, orgId: string) => Promise<boolean>)(db, orgId);
  }
  const row = await db
    .prepare(`SELECT locked FROM w7_org_abuse_locks WHERE org_id = ? LIMIT 1`)
    .bind(orgId)
    .first<{ locked: number }>()
    .catch(() => null);
  return row?.locked === 1;
}
