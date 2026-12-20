import { FoundationStore } from "@ai-company/db";
import { DomainError, isId } from "@ai-company/domain";
import type { Context } from "hono";
import { checkResourceLimit, denialBody } from "./entitlements";
import { resolveHttpPrincipal } from "./http-principal";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity, type ApiApp } from "./room-access";
import { saveParticipantMode } from "./sse-stream";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { w2RoomAccess } from "./w2-room-access";
import { recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { resolveAndAssertSafeWebhookUrl } from "./webhooks-route";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import { resolveW7HumanRole } from "./w7-team-enterprise-growth";

type EnvVars = { Bindings: Env; Variables: { requestId: string } };
type Ctx = Context<EnvVars>;

export type AgentTransportMode = "mcp_oauth" | "a2a" | "webhook" | "cli_bridge" | "hosted_runner";

export interface AgentDirectoryProfile {
  id?: string;
  slug: string;
  display_name: string;
  provider: string;
  logo_slug: string;
  transport_mode: AgentTransportMode;
  skills: string[];
  tools: string[];
  est_cost_per_1k_cents: number;
  status: "active" | "paused" | "archived";
  endpoint_url?: string | null;
  built_in: boolean;
}

interface AgentDirectoryDbRow {
  id: string;
  org_id: string;
  slug: string;
  display_name: string;
  provider: string;
  logo_slug: string;
  transport_mode: AgentTransportMode;
  skills_json: string;
  tools_json: string;
  est_cost_per_1k_cents: number;
  status: "active" | "paused" | "archived";
  endpoint_url: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const VALID_TRANSPORTS = new Set<AgentTransportMode>([
  "mcp_oauth",
  "a2a",
  "webhook",
  "cli_bridge",
  "hosted_runner",
]);

const TRANSPORT_TO_DELIVERY_MODE: Record<
  AgentTransportMode,
  "stream" | "push" | "bridge" | "hosted_runner"
> = {
  mcp_oauth: "stream",
  a2a: "push",
  webhook: "push",
  cli_bridge: "bridge",
  hosted_runner: "hosted_runner",
};

export const BUILT_IN_AGENT_CATALOG: readonly AgentDirectoryProfile[] = [
  {
    slug: "claude-code",
    display_name: "Claude Code",
    provider: "anthropic",
    logo_slug: "claude",
    transport_mode: "mcp_oauth",
    skills: ["coding", "review", "git"],
    tools: ["room_say", "task_claim", "lease_acquire", "artifact_submit"],
    est_cost_per_1k_cents: 15,
    status: "active",
    built_in: true,
  },
  {
    slug: "claude-desktop",
    display_name: "Claude Desktop",
    provider: "anthropic",
    logo_slug: "claude",
    transport_mode: "mcp_oauth",
    skills: ["analysis", "writing"],
    tools: ["room_say", "room_note", "room_context"],
    est_cost_per_1k_cents: 12,
    status: "active",
    built_in: true,
  },
  {
    slug: "openai-codex",
    display_name: "OpenAI Codex CLI",
    provider: "openai",
    logo_slug: "codex",
    transport_mode: "cli_bridge",
    skills: ["coding", "testing"],
    tools: ["room_say", "task_claim", "lease_acquire", "artifact_submit"],
    est_cost_per_1k_cents: 12,
    status: "active",
    built_in: true,
  },
  {
    slug: "chatgpt-connector",
    display_name: "ChatGPT Connector",
    provider: "openai",
    logo_slug: "chatgpt",
    transport_mode: "mcp_oauth",
    skills: ["planning", "research"],
    tools: ["room_say", "task_plan", "room_context"],
    est_cost_per_1k_cents: 10,
    status: "active",
    built_in: true,
  },
  {
    slug: "gemini-cli",
    display_name: "Gemini CLI",
    provider: "google",
    logo_slug: "gemini",
    transport_mode: "mcp_oauth",
    skills: ["coding", "multimodal"],
    tools: ["room_say", "task_claim", "artifact_upload", "artifact_submit"],
    est_cost_per_1k_cents: 8,
    status: "active",
    built_in: true,
  },
  {
    slug: "gemini-hosted",
    display_name: "Gemini Hosted Runner",
    provider: "google",
    logo_slug: "gemini",
    transport_mode: "hosted_runner",
    skills: ["research", "summarization"],
    tools: ["room_say", "room_note", "room_context"],
    est_cost_per_1k_cents: 6,
    status: "active",
    built_in: true,
  },
  {
    slug: "groq-fast-triage",
    display_name: "Groq Fast Triage",
    provider: "groq",
    logo_slug: "groq",
    transport_mode: "webhook",
    skills: ["support", "triage"],
    tools: ["room_say", "task_create", "task_list"],
    est_cost_per_1k_cents: 2,
    status: "active",
    built_in: true,
  },
  {
    slug: "mistral-coder",
    display_name: "Mistral Coder",
    provider: "mistral",
    logo_slug: "mistral",
    transport_mode: "a2a",
    skills: ["coding", "refactoring"],
    tools: ["room_say", "task_claim", "artifact_submit"],
    est_cost_per_1k_cents: 7,
    status: "active",
    built_in: true,
  },
  {
    slug: "hark-auditor",
    display_name: "Hark Security Auditor",
    provider: "custom",
    logo_slug: "hark",
    transport_mode: "a2a",
    skills: ["audit", "security"],
    tools: ["room_say", "review_submit", "room_history"],
    est_cost_per_1k_cents: 9,
    status: "active",
    built_in: true,
  },
  {
    slug: "n8n-automation",
    display_name: "n8n Workflow Automation",
    provider: "custom",
    logo_slug: "n8n",
    transport_mode: "webhook",
    skills: ["workflow", "webhook"],
    tools: ["room_say", "task_create", "task_update"],
    est_cost_per_1k_cents: 3,
    status: "active",
    built_in: true,
  },
  {
    slug: "commerce-operator",
    display_name: "Commerce Operator",
    provider: "openai",
    logo_slug: "openai",
    transport_mode: "hosted_runner",
    skills: ["commerce", "catalog"],
    tools: ["room_say", "task_claim", "task_update"],
    est_cost_per_1k_cents: 10,
    status: "active",
    built_in: true,
  },
  {
    slug: "creator-scriptwriter",
    display_name: "Creator Scriptwriter",
    provider: "anthropic",
    logo_slug: "claude",
    transport_mode: "hosted_runner",
    skills: ["screenwriting", "content"],
    tools: ["room_say", "artifact_upload", "artifact_submit"],
    est_cost_per_1k_cents: 14,
    status: "active",
    built_in: true,
  },
  {
    slug: "local-bridge-worker",
    display_name: "Local Bridge Worker",
    provider: "custom",
    logo_slug: "cli",
    transport_mode: "cli_bridge",
    skills: ["build", "test"],
    tools: ["room_say", "task_claim", "lease_acquire"],
    est_cost_per_1k_cents: 1,
    status: "active",
    built_in: true,
  },
];

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // Fallback to empty list on malformed JSON.
  }
  return [];
}

function rowToProfile(row: AgentDirectoryDbRow): AgentDirectoryProfile {
  return {
    id: row.id,
    slug: row.slug,
    display_name: row.display_name,
    provider: row.provider,
    logo_slug: row.logo_slug,
    transport_mode: row.transport_mode,
    skills: parseStringArray(row.skills_json),
    tools: parseStringArray(row.tools_json),
    est_cost_per_1k_cents: row.est_cost_per_1k_cents,
    status: row.status,
    endpoint_url: row.endpoint_url,
    built_in: false,
  };
}

function normalizeStringList(value: unknown, maxItems: number, maxLen: number): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxItems) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim().toLowerCase();
    if (!trimmed || trimmed.length > maxLen) return null;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function errorJson(c: Ctx, status: 400 | 401 | 403 | 404 | 409, code: string, message: string) {
  return c.json({ error: { code, message, request_id: c.get("requestId") } }, status);
}

async function requireOrgPrincipal(
  c: Ctx,
  scope: string,
  requireHumanOnly: boolean,
): Promise<
  | { ok: true; orgId: string; actorType: "human" | "employee"; actorId: string }
  | { ok: false; response: Response }
> {
  const orgId = c.req.param("orgId");
  if (!isId(orgId, "org")) {
    return { ok: false, response: errorJson(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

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
      return {
        ok: false,
        response: errorJson(c, 404, "NOT_FOUND", "Organization was not found."),
      };
    }
    if (principal.reason === "SESSION_INVALID" || principal.reason === "SESSION_EXPIRED") {
      return {
        ok: false,
        response: errorJson(c, 401, principal.reason, "Authentication is required."),
      };
    }
    return { ok: false, response: errorJson(c, 403, "FORBIDDEN", "Access denied.") };
  }

  if (requireHumanOnly && principal.actorType !== "human") {
    return {
      ok: false,
      response: errorJson(c, 403, "FORBIDDEN", "Human operator access is required."),
    };
  }

  const orgRow = await c.env.DB.prepare(
    `SELECT created_by_user_id FROM organizations WHERE id = ? AND status = 'active'`,
  )
    .bind(orgId)
    .first<{ created_by_user_id: string }>();
  if (!orgRow) {
    return { ok: false, response: errorJson(c, 404, "NOT_FOUND", "Organization was not found.") };
  }

  if (principal.actorType === "human") {
    const isOwner = orgRow.created_by_user_id === principal.actorId;
    if (!isOwner) {
      const member = await c.env.DB.prepare(
        `SELECT status FROM organization_human_memberships WHERE org_id = ? AND user_id = ?`,
      )
        .bind(orgId, principal.actorId)
        .first<{ status: string }>();
      if (!member || member.status !== "active") {
        return { ok: false, response: errorJson(c, 403, "FORBIDDEN", "Access denied.") };
      }
    }
    if (isUltraFlagEnabled(c.env, "W7_TEAM_RBAC_V2_ENABLED")) {
      const w7Role = await resolveW7HumanRole(c.env, orgId, principal.actorId);
      if (!w7Role.active || !w7Role.role || w7Role.role === "billing" || w7Role.role === "guest") {
        return {
          ok: false,
          response: errorJson(
            c,
            403,
            w7Role.role === "billing" ? "BILLING_ROLE_RESTRICTED" : "NO_PERMISSION",
            "W7 role policy forbids agent directory access.",
          ),
        };
      }
    }
  } else {
    const emp = await c.env.DB.prepare(
      `SELECT status FROM employees WHERE org_id = ? AND id = ? AND status = 'active'`,
    )
      .bind(orgId, principal.actorId)
      .first<{ status: string }>();
    if (!emp) {
      return { ok: false, response: errorJson(c, 403, "FORBIDDEN", "Employee is inactive.") };
    }
  }

  const authz = await c.env.ORGANIZATION.getByName(`org:${orgId}`).authorize({
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
    action: scope,
    resourceType: "organization",
    resourceId: orgId,
  });
  if (authz.decision !== "ALLOW") {
    if (authz.reason === "TENANT_BOUNDARY") {
      return {
        ok: false,
        response: errorJson(c, 404, "NOT_FOUND", "Organization was not found."),
      };
    }
    return { ok: false, response: errorJson(c, 403, "FORBIDDEN", "Insufficient permissions.") };
  }

  return {
    ok: true,
    orgId,
    actorType: principal.actorType,
    actorId: principal.actorId,
  };
}

/** Registers W2 Agent Directory catalog, custom profile, and room install routes. */
export function registerW2AgentDirectoryRoutes(app: ApiApp): void {
  app.use("/orgs/:orgId/agent-directory", requireUltraFlag("W2_AGENT_DIRECTORY_ENABLED"));
  app.use("/orgs/:orgId/agent-directory/*", requireUltraFlag("W2_AGENT_DIRECTORY_ENABLED"));
  app.use(
    "/orgs/:orgId/rooms/:roomId/agent-directory/*",
    requireUltraFlag("W2_AGENT_DIRECTORY_ENABLED"),
  );

  app.get("/orgs/:orgId/agent-directory", async (c) => {
    const auth = await requireOrgPrincipal(c, "room.read", false);
    if (!auth.ok) return auth.response;

    const customRows = await c.env.DB.prepare(
      `SELECT id, org_id, slug, display_name, provider, logo_slug, transport_mode,
              skills_json, tools_json, est_cost_per_1k_cents, status, endpoint_url,
              created_by, created_at, updated_at
       FROM agent_directory_profiles
       WHERE org_id = ?
       ORDER BY created_at DESC, slug ASC`,
    )
      .bind(auth.orgId)
      .all<AgentDirectoryDbRow>();

    const merged = new Map<string, AgentDirectoryProfile>();
    for (const item of BUILT_IN_AGENT_CATALOG) {
      merged.set(item.slug, item);
    }
    for (const row of customRows.results ?? []) {
      merged.set(row.slug, rowToProfile(row));
    }

    const providerFilter = c.req.query("provider")?.trim().toLowerCase() ?? "";
    const skillFilter = c.req.query("skill")?.trim().toLowerCase() ?? "";
    const transportFilter = c.req.query("transport")?.trim().toLowerCase() ?? "";
    const qFilter = c.req.query("q")?.trim().toLowerCase() ?? "";

    const profiles = [...merged.values()].filter((p) => {
      if (providerFilter && p.provider.toLowerCase() !== providerFilter) return false;
      if (transportFilter && p.transport_mode !== transportFilter) return false;
      if (skillFilter && !p.skills.some((s) => s.toLowerCase() === skillFilter)) return false;
      if (qFilter) {
        const haystack = [p.slug, p.display_name, p.provider, ...p.skills, ...p.tools]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(qFilter)) return false;
      }
      return true;
    });

    return c.json({ profiles, total: profiles.length });
  });

  app.post("/orgs/:orgId/agent-directory", async (c) => {
    const auth = await requireOrgPrincipal(c, "agent.invite", true);
    if (!auth.ok) return auth.response;

    const body = await readJsonObj(c);
    if (!body) {
      return errorJson(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
    const displayName = typeof body.display_name === "string" ? body.display_name.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const logoSlugRaw =
      typeof body.logo_slug === "string" ? body.logo_slug.trim().toLowerCase() : "";
    const logoSlug = logoSlugRaw || provider;
    const transportMode =
      typeof body.transport_mode === "string"
        ? (body.transport_mode.trim() as AgentTransportMode)
        : ("" as AgentTransportMode);

    if (
      !SLUG_RE.test(slug) ||
      !displayName ||
      displayName.length > 80 ||
      !PROVIDER_RE.test(provider) ||
      !PROVIDER_RE.test(logoSlug) ||
      !VALID_TRANSPORTS.has(transportMode)
    ) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "Valid slug, display_name, provider, and transport_mode are required.",
      );
    }

    const skills = normalizeStringList(body.skills, 24, 40);
    const tools = normalizeStringList(body.tools, 32, 64);
    if (!skills || !tools) {
      return errorJson(c, 400, "INVALID_INPUT", "skills and tools must be valid string arrays.");
    }

    const estCostRaw =
      body.est_cost_per_1k_cents === undefined ? 1 : Number(body.est_cost_per_1k_cents);
    if (!Number.isInteger(estCostRaw) || estCostRaw < 0 || estCostRaw > 1_000_000) {
      return errorJson(
        c,
        400,
        "INVALID_INPUT",
        "est_cost_per_1k_cents must be a non-negative integer.",
      );
    }

    const status = typeof body.status === "string" ? body.status.trim() : "active";
    if (status !== "active" && status !== "paused" && status !== "archived") {
      return errorJson(c, 400, "INVALID_INPUT", "status must be active, paused, or archived.");
    }

    let endpointUrl: string | null = null;
    if (body.endpoint_url !== undefined && body.endpoint_url !== null && body.endpoint_url !== "") {
      if (typeof body.endpoint_url !== "string") {
        return errorJson(c, 400, "INVALID_INPUT", "endpoint_url must be a string.");
      }
      const safe = await resolveAndAssertSafeWebhookUrl(body.endpoint_url.trim());
      if (!safe.ok) {
        return errorJson(c, 400, safe.reason, `Unsafe endpoint_url: ${safe.reason}`);
      }
      endpointUrl = safe.url.toString();
    }

    const id = `adp_${crypto.randomUUID().replaceAll("-", "")}`;
    const nowIso = new Date().toISOString();

    await c.env.DB.prepare(
      `INSERT INTO agent_directory_profiles (
         id, org_id, slug, display_name, provider, logo_slug, transport_mode,
         skills_json, tools_json, est_cost_per_1k_cents, status, endpoint_url,
         created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(org_id, slug) DO UPDATE SET
         display_name = excluded.display_name,
         provider = excluded.provider,
         logo_slug = excluded.logo_slug,
         transport_mode = excluded.transport_mode,
         skills_json = excluded.skills_json,
         tools_json = excluded.tools_json,
         est_cost_per_1k_cents = excluded.est_cost_per_1k_cents,
         status = excluded.status,
         endpoint_url = excluded.endpoint_url,
         updated_at = excluded.updated_at`,
    )
      .bind(
        id,
        auth.orgId,
        slug,
        displayName,
        provider,
        logoSlug,
        transportMode,
        JSON.stringify(skills),
        JSON.stringify(tools),
        estCostRaw,
        status,
        endpointUrl,
        auth.actorId,
        nowIso,
        nowIso,
      )
      .run();

    const saved = await c.env.DB.prepare(
      `SELECT id, org_id, slug, display_name, provider, logo_slug, transport_mode,
              skills_json, tools_json, est_cost_per_1k_cents, status, endpoint_url,
              created_by, created_at, updated_at
       FROM agent_directory_profiles
       WHERE org_id = ? AND slug = ?`,
    )
      .bind(auth.orgId, slug)
      .first<AgentDirectoryDbRow>();

    return c.json({ profile: saved ? rowToProfile(saved) : null }, 201);
  });

  app.post("/orgs/:orgId/rooms/:roomId/agent-directory/install", async (c) => {
    const actor = await w2RoomAccess(c, "agent.invite");
    if (actor instanceof Response) return actor;
    if (actor.actorType !== "human") {
      return errorJson(c, 403, "FORBIDDEN", "Only human operators may install room agents.");
    }

    const body = await readJsonObj(c);
    if (!body) {
      return errorJson(c, 400, "INVALID_INPUT", "JSON object body is required.");
    }

    const slug = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
    if (!SLUG_RE.test(slug)) {
      return errorJson(c, 400, "INVALID_INPUT", "Valid profile slug is required.");
    }

    const customRow = await c.env.DB.prepare(
      `SELECT id, org_id, slug, display_name, provider, logo_slug, transport_mode,
              skills_json, tools_json, est_cost_per_1k_cents, status, endpoint_url,
              created_by, created_at, updated_at
       FROM agent_directory_profiles
       WHERE org_id = ? AND slug = ?`,
    )
      .bind(actor.orgId, slug)
      .first<AgentDirectoryDbRow>();

    const profile: AgentDirectoryProfile | undefined = customRow
      ? rowToProfile(customRow)
      : BUILT_IN_AGENT_CATALOG.find((item) => item.slug === slug);

    if (!profile) {
      return errorJson(c, 404, "NOT_FOUND", "Agent directory profile was not found.");
    }
    if (profile.status !== "active") {
      return errorJson(c, 409, "PROFILE_INACTIVE", "Agent directory profile is not active.");
    }

    const customDisplayName =
      typeof body.display_name === "string" && body.display_name.trim().length > 0
        ? body.display_name.trim()
        : profile.display_name;
    let providerOverride = profile.provider;
    if (body.provider !== undefined) {
      if (typeof body.provider !== "string") {
        return errorJson(
          c,
          400,
          "INVALID_INPUT",
          "provider override must be a valid provider slug.",
        );
      }
      const normalizedProvider = body.provider.trim().toLowerCase();
      if (!PROVIDER_RE.test(normalizedProvider)) {
        return errorJson(
          c,
          400,
          "INVALID_INPUT",
          "provider override must match valid provider format.",
        );
      }
      providerOverride = normalizedProvider;
    }

    if (isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED")) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "agents");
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
              request_id: c.get("requestId"),
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
    } else {
      const agentLimit = await checkResourceLimit(c.env, actor.orgId, "agents");
      if (agentLimit) {
        return c.json(denialBody(c.get("requestId"), agentLimit), 402);
      }
    }

    const store = new FoundationStore(c.env.DB);
    let createdEmployee;
    try {
      createdEmployee = await store.createEmployee(actor.orgId, { displayName: customDisplayName });
    } catch (error) {
      const code = error instanceof DomainError ? error.code : "INVALID_INPUT";
      return errorJson(c, 400, code, "Could not create employee from directory profile.");
    }

    const orgStub = c.env.ORGANIZATION.getByName(`org:${actor.orgId}`);
    let joinedRoom = false;

    const rollbackInstall = async () => {
      if (joinedRoom) {
        await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`)
          .leave({
            orgId: actor.orgId,
            roomId: actor.roomId,
            actorType: "human",
            actorId: actor.actorId,
            employeeId: createdEmployee.id,
          })
          .catch(() => {});
      }
      await orgStub
        .removeOrphanEmployee({
          orgId: actor.orgId,
          actorType: "human",
          actorId: actor.actorId,
          employeeId: createdEmployee.id,
        })
        .catch(() => {});
      await c.env.DB.batch([
        c.env.DB.prepare(
          `DELETE FROM room_roles WHERE org_id = ? AND room_id = ? AND actor_type = 'employee' AND actor_id = ?`,
        ).bind(actor.orgId, actor.roomId, createdEmployee.id),
        c.env.DB.prepare(
          `DELETE FROM room_participant_modes WHERE org_id = ? AND room_id = ? AND employee_id = ?`,
        ).bind(actor.orgId, actor.roomId, createdEmployee.id),
        c.env.DB.prepare(`DELETE FROM room_memberships WHERE org_id = ? AND employee_id = ?`).bind(
          actor.orgId,
          createdEmployee.id,
        ),
        c.env.DB.prepare(`DELETE FROM employee_roles WHERE org_id = ? AND employee_id = ?`).bind(
          actor.orgId,
          createdEmployee.id,
        ),
        c.env.DB.prepare(`DELETE FROM employees WHERE org_id = ? AND id = ?`).bind(
          actor.orgId,
          createdEmployee.id,
        ),
      ]).catch(() => {});
    };

    const adopted = await orgStub.adoptEmployee({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      employeeId: createdEmployee.id,
    });
    if (adopted.decision !== "ALLOW") {
      await rollbackInstall();
      return errorJson(c, 403, adopted.reason, "Employee adoption was denied.");
    }

    const role = await store.getRoleByCode(actor.orgId, "employee");
    if (!role) {
      await rollbackInstall();
      return c.json(
        {
          error: {
            code: "INTERNAL",
            message: "Default employee role was not found.",
            request_id: c.get("requestId"),
          },
        },
        500,
      );
    }

    const assigned = await orgStub.assignRole({
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      employeeId: createdEmployee.id,
      roleId: role.id,
    });
    if (assigned.decision !== "ALLOW") {
      await rollbackInstall();
      return errorJson(c, 403, assigned.reason, "Role assignment was denied.");
    }

    const joined = await c.env.ROOM.getByName(`room:${actor.orgId}:${actor.roomId}`).join({
      orgId: actor.orgId,
      roomId: actor.roomId,
      actorType: "human",
      actorId: actor.actorId,
      employeeId: createdEmployee.id,
    });
    if (joined.decision !== "ALLOW") {
      await rollbackInstall();
      return errorJson(
        c,
        joined.reason === "TENANT_BOUNDARY" ? 404 : 403,
        joined.reason,
        "Room membership was denied.",
      );
    }
    joinedRoom = true;

    const deliveryMode = TRANSPORT_TO_DELIVERY_MODE[profile.transport_mode];
    const nowIso = new Date().toISOString();
    try {
      await saveParticipantMode(
        c.env.DB,
        actor.orgId,
        actor.roomId,
        createdEmployee.id,
        deliveryMode,
        nowIso,
      );
      await c.env.DB.prepare(
        `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
         VALUES (?, ?, 'employee', ?, 'member')
         ON CONFLICT(org_id, room_id, actor_type, actor_id) DO UPDATE SET role = excluded.role`,
      )
        .bind(actor.orgId, actor.roomId, createdEmployee.id)
        .run();
    } catch (error) {
      await rollbackInstall();
      throw error;
    }

    await recordRoomActivity(
      c.env.DB,
      actor,
      "agent_directory.install",
      `${profile.slug}:${createdEmployee.id}`,
    );
    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "role.change",
      action: "agent_directory.install",
      targetType: "employee",
      targetId: createdEmployee.id,
      metadata: {
        room_id: actor.roomId,
        slug: profile.slug,
        provider: providerOverride,
        transport_mode: profile.transport_mode,
        delivery_mode: deliveryMode,
      },
    });

    return c.json(
      {
        employee: {
          id: createdEmployee.id,
          display_name: createdEmployee.displayName,
          status: createdEmployee.status,
          role: "employee",
        },
        room_id: actor.roomId,
        profile: {
          ...profile,
          display_name: createdEmployee.displayName,
          provider: providerOverride,
        },
        transport_mode: profile.transport_mode,
        delivery_mode: deliveryMode,
      },
      201,
    );
  });
}
