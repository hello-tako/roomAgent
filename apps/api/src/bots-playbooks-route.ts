import { FoundationStore } from "@ai-company/db";
import {
  BOT_TEMPLATES,
  DAILY_PLAYBOOKS,
  DomainError,
  buildQuickConnectBundle,
  createId,
  getBotTemplate,
  getRoomPlaybook,
  isGatewayProtocol,
  isId,
  type GatewayProtocol,
} from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { checkResourceLimit, denialBody } from "./entitlements";
import { generateGatewayToken, randomHex, resolveGatewayPrincipal } from "./gateway-auth";
import { extractCookieSessionToken, resolveHttpPrincipal } from "./http-principal";
import { isUltraFlagEnabled } from "./ultra-flags";
import { moderateEmployeeMessageIfNeeded } from "./v11-moderation";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import { enforceW7RoomRbacIfEnabled, resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type ApiApp = Hono<EnvVars>;
type Ctx = Context<EnvVars>;

async function requireHumanOwnerOrManager(
  c: Ctx,
  orgId: string,
  requiredPermissions: string[],
): Promise<{ ok: true; userId: string } | { ok: false; response: Response }> {
  const requestId = c.get("requestId");
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");
  if (auth.trim() ? !/^hum_[0-9a-f]{64}$/.test(token) : !extractCookieSessionToken(cookieHeader)) {
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code: "SESSION_INVALID",
            message: "Human session is required.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const principal = await resolveHttpPrincipal(
    c.env,
    orgId,
    token ? auth : undefined,
    undefined,
    requiredPermissions[0] ?? "",
    {
      cookieHeader,
      method: c.req.method,
      csrfHeader: c.req.header("x-csrf-token") ?? c.req.header("x-kumiro-csrf"),
      request: c.req.raw,
    },
  );
  if (principal.decision !== "ALLOW" || principal.actorType !== "human" || !principal.actorId) {
    if (principal.reason === "CSRF_INVALID") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: "CSRF_INVALID",
              message: "Valid CSRF double-submit token is required.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
    if (principal.reason === "TOTP_CHECK_FAILED" || principal.reason === "STORAGE_ERROR") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: principal.reason,
              message: "Session verification is temporarily unavailable.",
              request_id: requestId,
            },
          },
          503,
        ),
      };
    }
    const code = principal.reason || "SESSION_INVALID";
    return {
      ok: false,
      response: c.json(
        {
          error: {
            code,
            message:
              code === "TOTP_REQUIRED"
                ? "Two-factor authentication is required."
                : "Human session is not valid.",
            request_id: requestId,
          },
        },
        401,
      ),
    };
  }
  const userId = principal.actorId;
  if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
    const w7Role = await resolveW7HumanRole(c.env, orgId, userId);
    if (!w7Role.active || !w7Role.role || w7Role.role === "billing" || w7Role.role === "guest") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
              message: "Permission denied.",
              request_id: requestId,
            },
          },
          403,
        ),
      };
    }
  }
  for (const perm of requiredPermissions) {
    const decision = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
      orgId,
      actorType: "human",
      actorId: userId,
      action: perm,
      resourceType: "organization",
      resourceId: orgId,
    });
    if (decision.decision !== "ALLOW") {
      return {
        ok: false,
        response: c.json(
          {
            error: {
              code: decision.reason,
              message: "Permission denied.",
              request_id: requestId,
            },
          },
          decision.reason === "TENANT_BOUNDARY" ? 404 : 403,
        ),
      };
    }
  }
  return { ok: true, userId };
}

async function resolvePlaybookPrincipal(
  c: Ctx,
  orgId: string,
  roomId: string,
): Promise<
  | { ok: true; actorType: "human" | "employee"; actorId: string; canAssign: boolean }
  | { ok: false; response: Response }
> {
  const requestId = c.get("requestId");
  const auth = c.req.header("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const cookieHeader = c.req.header("cookie");
  if (
    /^hum_[0-9a-f]{64}$/.test(token) ||
    (!auth.trim() && Boolean(extractCookieSessionToken(cookieHeader)))
  ) {
    const human = await requireHumanOwnerOrManager(c, orgId, ["task.create", "room.message.send"]);
    if (!human.ok) return human;
    return { ok: true, actorType: "human", actorId: human.userId, canAssign: true };
  }
  const gw = await resolveGatewayPrincipal(c.env, auth, orgId, "task.create", {
    request: c.req.raw,
    roomId,
  });
  if (gw.decision === "ALLOW" && gw.permissions.has("room.message.send")) {
    return {
      ok: true,
      actorType: gw.actorType,
      actorId: gw.actorId,
      canAssign: gw.permissions.has("task.assign"),
    };
  }
  const reason =
    gw.decision === "ALLOW"
      ? gw.tokenKind === "dpop_ephemeral_task"
        ? "SCOPE_ATTENUATED_DENIED"
        : "NO_SCOPE"
      : gw.reason;
  const status =
    reason === "TENANT_BOUNDARY"
      ? 404
      : reason === "NO_SCOPE" ||
          reason === "SUSPENDED_AGENT_DENY" ||
          reason === "SCOPE_ATTENUATED_DENIED" ||
          reason === "TOKEN_ROOM_SCOPE_MISMATCH"
        ? 403
        : 401;
  return {
    ok: false,
    response: c.json(
      {
        error: {
          code: reason,
          message: "Authorized human session or scoped gateway token is required.",
          request_id: requestId,
        },
      },
      status,
    ),
  };
}

interface ActiveRoomEmployee {
  id: string;
  display_name: string;
}

function normalizeMatchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().normalize("NFC");
}

export function tokenizeMatchWords(value: string): string[] {
  return normalizeMatchText(value)
    .replace(
      /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])([A-Za-z0-9])/gu,
      "$1 $2",
    )
    .replace(
      /([A-Za-z0-9])([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu,
      "$1 $2",
    )
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter((part) => part.length > 0);
}

function containsTokenPhrase(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    let matched = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export function matchPlaybookStepEmployee(
  recommendedTemplates: readonly string[] | undefined,
  roomEmployees: readonly ActiveRoomEmployee[],
): ActiveRoomEmployee | null {
  if (!recommendedTemplates?.length || roomEmployees.length === 0) return null;
  for (const templateId of recommendedTemplates) {
    const trimmed = templateId.trim();
    if (!trimmed) continue;
    const tpl = getBotTemplate(trimmed);
    const needles = [
      ...new Set(
        [
          normalizeMatchText(trimmed),
          normalizeMatchText(trimmed.replace(/-/g, " ")),
          tpl ? normalizeMatchText(tpl.name.trim()) : "",
        ].filter((v) => v.length > 0),
      ),
    ];
    const exact = roomEmployees.find((emp) =>
      needles.includes(normalizeMatchText(emp.display_name.trim())),
    );
    if (exact) return exact;
    const needleTokenPhrases = needles
      .map((needle) => tokenizeMatchWords(needle))
      .filter((tokens) => tokens.length > 0);
    const partial = roomEmployees.find((emp) => {
      const empTokens = tokenizeMatchWords(emp.display_name);
      return needleTokenPhrases.some((phrase) => containsTokenPhrase(empTokens, phrase));
    });
    if (partial) return partial;
  }
  return null;
}

export function registerBotAndPlaybookRoutes(app: ApiApp): void {
  // Public curated catalog of Coding + Daily-Work Bot templates
  app.get("/v1/bot-templates", (c) => {
    const category = c.req.query("category");
    const items =
      category === "coding" || category === "daily_work" || category === "universal"
        ? BOT_TEMPLATES.filter((t) => t.category === category)
        : BOT_TEMPLATES;
    return c.json({ templates: items });
  });

  // Public curated catalog of Daily-Work & Engineering Room Playbooks
  app.get("/v1/playbooks", (c) => {
    const category = c.req.query("category");
    const items =
      category === "daily_work" || category === "engineering"
        ? DAILY_PLAYBOOKS.filter((p) => p.category === category)
        : DAILY_PLAYBOOKS;
    return c.json({ playbooks: items });
  });

  // 1-Click Zero-Trust Bot Onboarding: hire -> assign least-privilege role -> join room -> issue scoped PAT
  app.post("/v1/orgs/:orgId/bots/quick-connect", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    if (!isId(orgId, "org")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const human = await requireHumanOwnerOrManager(c, orgId, [
      "agent.invite",
      "agent.role.assign",
      "runtime.bind",
    ]);
    if (!human.ok) return human.response;

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid JSON body.", request_id: requestId } },
        400,
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(
        {
          error: { code: "INVALID_INPUT", message: "Expected JSON object.", request_id: requestId },
        },
        400,
      );
    }
    const rec = body as Record<string, unknown>;
    const templateId = typeof rec.template_id === "string" ? rec.template_id.trim() : "";
    const template = getBotTemplate(templateId);
    if (!template) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "Unknown bot template_id.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    const rawProtocol =
      typeof rec.protocol === "string" && rec.protocol.trim()
        ? rec.protocol.trim()
        : template.defaultProtocol;
    if (!isGatewayProtocol(rawProtocol) || !template.supportedProtocols.includes(rawProtocol)) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: `Protocol "${rawProtocol}" is not supported by template "${template.id}".`,
            request_id: requestId,
          },
        },
        400,
      );
    }
    const protocol: GatewayProtocol = rawProtocol;

    const displayName =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim().slice(0, 64)
        : template.name;

    const roomId =
      typeof rec.room_id === "string" && rec.room_id.trim() ? rec.room_id.trim() : null;
    if (roomId && !isId(roomId, "room")) {
      return c.json(
        { error: { code: "INVALID_INPUT", message: "Invalid room_id.", request_id: requestId } },
        400,
      );
    }

    const expiresInDays =
      rec.expires_in_days === undefined || rec.expires_in_days === null
        ? 90
        : Number(rec.expires_in_days);
    if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
      return c.json(
        {
          error: {
            code: "INVALID_INPUT",
            message: "expires_in_days must be between 1 and 365.",
            request_id: requestId,
          },
        },
        400,
      );
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, orgId, "agents");
      if (!w7Eval.allow) {
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for agents. Upgrade required.",
              request_id: requestId,
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
    } else {
      const agentLimit = await checkResourceLimit(c.env, orgId, "agents");
      if (agentLimit) {
        return c.json(denialBody(requestId, agentLimit), 402);
      }
    }

    const store = new FoundationStore(c.env.DB);
    let createdEmployee;
    try {
      createdEmployee = await store.createEmployee(orgId, { displayName });
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "INVALID_INPUT";
      return c.json(
        { error: { code, message: "Could not create bot employee.", request_id: requestId } },
        400,
      );
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${orgId}`);
    let joinedRoomId: string | null = null;
    // L6: Clean up RoomDO, OrganizationDO, and D1 state if any subsequent provisioning step fails, logging all errors.
    const cleanupOrphanEmployee = async (failureStage: string, cause?: unknown) => {
      console.error(
        JSON.stringify({
          level: "error",
          scope: "quick_connect_rollback",
          request_id: requestId,
          org_id: orgId,
          employee_id: createdEmployee.id,
          stage: failureStage,
          detail: cause instanceof Error ? cause.message.slice(0, 200) : undefined,
        }),
      );
      if (joinedRoomId) {
        try {
          await c.env.ROOM.getByName(`room:${orgId}:${joinedRoomId}`).leave({
            orgId,
            roomId: joinedRoomId,
            actorType: "human",
            actorId: human.userId,
            employeeId: createdEmployee.id,
          });
        } catch (err) {
          console.error(
            JSON.stringify({
              level: "error",
              scope: "quick_connect_rollback_room_do",
              request_id: requestId,
              org_id: orgId,
              room_id: joinedRoomId,
              employee_id: createdEmployee.id,
              detail: err instanceof Error ? err.message.slice(0, 200) : "unknown",
            }),
          );
        }
      }
      try {
        await orgStub.removeOrphanEmployee({
          orgId,
          actorType: "human",
          actorId: human.userId,
          employeeId: createdEmployee.id,
        });
      } catch (err) {
        console.error(
          JSON.stringify({
            level: "error",
            scope: "quick_connect_rollback_org_do",
            request_id: requestId,
            org_id: orgId,
            employee_id: createdEmployee.id,
            detail: err instanceof Error ? err.message.slice(0, 200) : "unknown",
          }),
        );
      }
      try {
        await c.env.DB.batch([
          c.env.DB.prepare(
            `DELETE FROM room_memberships WHERE org_id = ? AND employee_id = ?`,
          ).bind(orgId, createdEmployee.id),
          c.env.DB.prepare(`DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ?`).bind(
            orgId,
            createdEmployee.id,
          ),
          c.env.DB.prepare(`DELETE FROM employees WHERE org_id = ? AND id = ?`).bind(
            orgId,
            createdEmployee.id,
          ),
        ]);
      } catch (err) {
        console.error(
          JSON.stringify({
            level: "error",
            scope: "quick_connect_rollback_d1",
            request_id: requestId,
            org_id: orgId,
            employee_id: createdEmployee.id,
            detail: err instanceof Error ? err.message.slice(0, 200) : "unknown",
          }),
        );
      }
    };

    const adopted = await orgStub.adoptEmployee({
      orgId,
      actorType: "human",
      actorId: human.userId,
      employeeId: createdEmployee.id,
    });
    if (adopted.decision !== "ALLOW") {
      await cleanupOrphanEmployee(`adopt:${adopted.reason}`);
      return c.json(
        { error: { code: adopted.reason, message: "Bot adoption denied.", request_id: requestId } },
        403,
      );
    }

    // Assign least-privilege template role (never owner)
    const role = await store.getRoleByCode(orgId, template.defaultRole);
    if (!role) {
      await cleanupOrphanEmployee("role_not_found");
      return c.json(
        {
          error: {
            code: "INTERNAL",
            message: "Default role template was not found.",
            request_id: requestId,
          },
        },
        500,
      );
    }
    const roleAssigned = await orgStub.assignRole({
      orgId,
      actorType: "human",
      actorId: human.userId,
      employeeId: createdEmployee.id,
      roleId: role.id,
    });
    if (roleAssigned.decision !== "ALLOW") {
      await cleanupOrphanEmployee(`assign_role:${roleAssigned.reason}`);
      return c.json(
        {
          error: {
            code: roleAssigned.reason,
            message: "Role assignment denied.",
            request_id: requestId,
          },
        },
        403,
      );
    }

    // Optionally join the target room
    if (roomId) {
      const joined = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).join({
        orgId,
        roomId,
        actorType: "human",
        actorId: human.userId,
        employeeId: createdEmployee.id,
      });
      if (joined.decision !== "ALLOW") {
        await cleanupOrphanEmployee(`room_join:${joined.reason}`);
        return c.json(
          {
            error: {
              code: joined.reason,
              message: "Could not add bot to room.",
              request_id: requestId,
            },
          },
          joined.reason === "TENANT_BOUNDARY" ? 404 : 403,
        );
      }
      joinedRoomId = roomId;
    }

    // M1: Strict least-privilege intersection (template ∩ employee permissions ∩ creator permissions)
    const [described, creatorDescribed, orgRow] = await Promise.all([
      orgStub.describeActor({
        orgId,
        actorType: "employee",
        actorId: createdEmployee.id,
      }),
      orgStub.describeActor({
        orgId,
        actorType: "human",
        actorId: human.userId,
      }),
      c.env.DB.prepare(`SELECT created_by_user_id FROM organizations WHERE id = ?`)
        .bind(orgId)
        .first<{ created_by_user_id: string }>(),
    ]);
    const isPrimaryOwner = orgRow?.created_by_user_id === human.userId;
    const held = new Set<string>(described.permissions);
    const creatorPerms = new Set<string>(creatorDescribed.permissions);
    const scopes = template.recommendedScopes
      .filter(
        (s) => held.has(s) && creatorPerms.has(s) && (s !== "override.security" || isPrimaryOwner),
      )
      .sort();

    const generated = await generateGatewayToken("bot_pat");
    const tokenId = createId("tok");
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + expiresInDays * 86_400_000).toISOString();

    try {
      await c.env.DB.prepare(
        `INSERT INTO gateway_tokens
           (id, org_id, actor_type, actor_id, token_kind, token_prefix, token_hash,
            scopes_json, name, expires_at, created_at, created_by_user_id)
         VALUES (?, ?, 'employee', ?, 'bot_pat', ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          tokenId,
          orgId,
          createdEmployee.id,
          generated.prefix,
          generated.hash,
          JSON.stringify(scopes),
          `${template.name} (${protocol.toUpperCase()})`,
          expiresAt,
          createdAt,
          human.userId,
        )
        .run();
    } catch (error) {
      await cleanupOrphanEmployee("insert_token", error);
      throw error;
    }

    const url = new URL(c.req.url);
    const apiBase = `${url.protocol}//${url.host}`;
    const connection = buildQuickConnectBundle({
      apiBase,
      orgId,
      roomId: joinedRoomId,
      employeeId: createdEmployee.id,
      displayName: createdEmployee.displayName,
      protocol,
      token: generated.raw,
    });

    c.header("cache-control", "no-store");
    return c.json(
      {
        template_id: template.id,
        employee: {
          id: createdEmployee.id,
          display_name: createdEmployee.displayName,
          status: createdEmployee.status,
          role: template.defaultRole,
        },
        room_id: joinedRoomId,
        token_id: tokenId,
        token: generated.raw,
        token_prefix: generated.prefix,
        scopes,
        expires_at: expiresAt,
        protocol,
        connection,
      },
      201,
    );
  });

  // Run a built-in Daily-Work or Engineering Playbook inside a Room
  app.post("/v1/orgs/:orgId/rooms/:roomId/playbooks/:playbookId/run", async (c) => {
    const requestId = c.get("requestId");
    const orgId = c.req.param("orgId");
    const roomId = c.req.param("roomId");
    const playbookId = c.req.param("playbookId");

    if (!isId(orgId, "org") || !isId(roomId, "room")) {
      return c.json(
        {
          error: {
            code: "NOT_FOUND",
            message: "Organization or room was not found.",
            request_id: requestId,
          },
        },
        404,
      );
    }

    const playbook = getRoomPlaybook(playbookId);
    if (!playbook) {
      return c.json(
        { error: { code: "NOT_FOUND", message: "Playbook was not found.", request_id: requestId } },
        404,
      );
    }

    const principal = await resolvePlaybookPrincipal(c, orgId, roomId);
    if (!principal.ok) return principal.response;
    if (principal.actorType === "human") {
      const w7Rbac = await enforceW7RoomRbacIfEnabled(
        c.env,
        orgId,
        principal.actorId,
        roomId,
        "task.create",
      );
      if (!w7Rbac.allow) {
        return c.json(
          {
            error: {
              code: w7Rbac.reason,
              message: "W7 role policy forbids running playbooks in this room.",
              request_id: requestId,
            },
          },
          403,
        );
      }
    }
    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, orgId, "tasks");
      if (!w7Eval.allow) {
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for tasks. Upgrade required.",
              request_id: requestId,
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
    }

    let contextNote = "";
    try {
      const raw = await c.req.json();
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const note = (raw as Record<string, unknown>).context;
        if (typeof note === "string") {
          contextNote = note.trim().slice(0, 500);
        }
      }
    } catch {
      // Optional JSON body
    }

    const roomEmployees = (
      await c.env.DB.prepare(
        `SELECT e.id, e.display_name
         FROM room_memberships m
         JOIN employees e ON e.org_id = m.org_id AND e.id = m.employee_id
         WHERE m.org_id = ? AND m.room_id = ? AND m.status = 'active' AND e.status = 'active'
         ORDER BY m.joined_at ASC, e.id ASC`,
      )
        .bind(orgId, roomId)
        .all<ActiveRoomEmployee>()
    ).results;

    const taskStub = c.env.TASK.getByName(`tasks:${orgId}`);
    const createdByKey = new Map<string, string>();
    const matchedIds = new Set<string>();
    const mentionLabels = new Set<string>();
    const createdTasks: Array<{
      key: string;
      task_id: string;
      title: string;
      state: string;
      assignee_id: string | null;
    }> = [];

    for (const step of playbook.steps) {
      const dependsOn = step.dependsOnKeys
        .map((k) => createdByKey.get(k))
        .filter((id): id is string => typeof id === "string");
      const objective = contextNote
        ? `${step.objective}\n\nContext: ${contextNote}`
        : step.objective;

      const res = await taskStub.execute({
        orgId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        idempotencyKey: `pb_${randomHex(10)}`,
        command: "create",
        taskId: null,
        assigneeId: null,
        title: step.title,
        objective,
        roomId,
        dependsOn,
      });
      if (res.decision !== "ALLOW" || !res.taskId) {
        return c.json(
          {
            error: {
              code: res.reason,
              message: `Playbook step "${step.key}" failed.`,
              request_id: requestId,
            },
          },
          res.reason === "TENANT_BOUNDARY" ? 404 : 403,
        );
      }

      let finalState = res.state ?? "CREATED";
      let assigneeId: string | null = null;
      const matched = matchPlaybookStepEmployee(step.recommendedTemplates, roomEmployees);
      if (matched && principal.canAssign) {
        // TaskDO.create always initializes assignee_id to null; follow up with an authorized assign.
        const assigned = await taskStub.execute({
          orgId,
          actorType: principal.actorType,
          actorId: principal.actorId,
          idempotencyKey: `pbasg_${randomHex(10)}`,
          command: "assign",
          taskId: res.taskId,
          assigneeId: matched.id,
          title: null,
          objective: null,
          roomId: null,
          dependsOn: [],
        });
        if (assigned.decision === "ALLOW") {
          assigneeId = matched.id;
          finalState = assigned.state ?? finalState;
          matchedIds.add(matched.id);
          const hasAt = matched.display_name.includes("@");
          const safeName = matched.display_name.replaceAll("@", "").replace(/\s+/g, " ").trim();
          if (safeName.length > 0) {
            mentionLabels.add(
              hasAt || /^(?:all|here)\b/i.test(safeName) ? safeName : `@${safeName}`,
            );
          }
        }
      }

      createdByKey.set(step.key, res.taskId);
      createdTasks.push({
        key: step.key,
        task_id: res.taskId,
        title: step.title,
        state: finalState,
        assignee_id: assigneeId,
      });
    }

    const mentionSuffix = mentionLabels.size > 0 ? ` ${[...mentionLabels].join(" ")}` : "";
    const baseAnnouncement = `${playbook.announcement}${mentionSuffix}`;
    const announcementText = contextNote
      ? `${baseAnnouncement}\nContext: ${contextNote}`
      : baseAnnouncement;

    const announcementIdempotencyKey = `pbmsg_${randomHex(10)}`;
    const announcementTaskId = createdTasks[0]?.task_id ?? null;
    let announcementSeq: number | null = null;
    let announcementPendingMessageId: string | null = null;

    let shouldPostAnnouncement = true;
    if (principal.actorType === "employee") {
      const moderation = await moderateEmployeeMessageIfNeeded(c.env, {
        orgId,
        roomId,
        employeeId: principal.actorId,
        body: announcementText,
        metadata: {
          source: "playbook",
          idempotency_key: announcementIdempotencyKey,
          ...(announcementTaskId ? { task_id: announcementTaskId } : {}),
          ...(matchedIds.size > 0 ? { mentions: [...matchedIds] } : {}),
        },
      });
      if (moderation.action === "queued") {
        announcementPendingMessageId = moderation.id;
        shouldPostAnnouncement = false;
      } else if (moderation.action === "deny") {
        shouldPostAnnouncement = false;
      }
    }

    if (shouldPostAnnouncement) {
      const posted = await c.env.ROOM.getByName(`room:${orgId}:${roomId}`).postMessage({
        orgId,
        roomId,
        actorType: principal.actorType,
        actorId: principal.actorId,
        body: announcementText,
        idempotencyKey: announcementIdempotencyKey,
        taskId: announcementTaskId,
        ...(matchedIds.size > 0 ? { mentionsJson: JSON.stringify([...matchedIds]) } : {}),
      });
      if (posted.decision === "ALLOW") {
        announcementSeq = posted.event?.seq ?? null;
      }
    }

    return c.json(
      {
        playbook_id: playbook.id,
        playbook_name: playbook.name,
        room_id: roomId,
        tasks: createdTasks,
        announcement_seq: announcementSeq,
        ...(announcementPendingMessageId
          ? {
              announcement_status: "pending_approval",
              announcement_pending_message_id: announcementPendingMessageId,
            }
          : {}),
      },
      201,
    );
  });
}
