// Unlike staging, this is disabled by default, has no simulator override and requires
// a separately pre-positioned receipt IN the physical DB as well as an owner JWT.
import { brandUrls, createId, sha256Hex } from "@ai-company/domain";
import { PUBLIC_D1_DATABASE_ID, STAGING_D1_DATABASE_ID } from "@ai-company/db";
import { ROLE_TEMPLATES } from "@ai-company/policy";
import type { Hono } from "hono";
import manifest from "../../../deploy/d1/migrations.manifest.json";
import { accessConfig, verifyAccessJwt } from "./access-jwt";
import { limitedBody } from "./platform-control";

type App = Hono<{ Bindings: Env; Variables: { requestId: string } }>;
const fields = [
  "environment",
  "worker",
  "accountId",
  "databaseId",
  "databaseName",
  "zoneId",
  "repositorySha",
  "schemaDigest",
  "orgName",
  "ownerDisplayName",
  "issuer",
  "subject",
  "email",
  "adminAudience",
  "approvalRef",
  "expiresAt",
] as const;
type Plan = Record<(typeof fields)[number], string>;
type Vars = Partial<
  Record<
    | "ENV"
    | "KUMIRO_FIRST_OWNER"
    | "KUMIRO_RELEASE_SHA"
    | "KUMIRO_BOOTSTRAP_DIGEST"
    | "ACCESS_TEAM_DOMAIN"
    | "ACCESS_AUD"
    | "ADMIN_ACCESS_AUD"
    | "OAUTH_ENABLED"
    | "STAGING_OPERATOR_BOOTSTRAP"
    | "LOCAL_PRODUCT_FIXTURE",
    string
  >
>;
const hex = (v: string, n: number) =>
  new RegExp("^[a-f0-9]{" + n + "}$").test(v) && new Set(v).size > 1;
const endpoint = "/admin/bootstrap/first-owner";
const reply = (status: number, state: string) =>
  Response.json(
    { state },
    { status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );
const migrations = manifest.migrations.map((m) => [m.name, m.sha256]);
export async function kumiroPlanDigest(plan: Plan) {
  return sha256Hex(
    JSON.stringify(
      Object.fromEntries(Object.entries(plan).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    ),
  );
}

function planOf(input: unknown, env: Vars, now: number): Plan | null {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== fields.length ||
    !fields.every((k) => Object.hasOwn(input, k) && typeof (input as Plan)[k] === "string")
  )
    return null;
  const p = input as Plan;
  if (
    p.environment !== "prod-kumiro" ||
    p.worker !== "kumiro-api" ||
    p.databaseName !== "kumiro-prod-db" ||
    !hex(p.accountId, 32) ||
    !hex(p.zoneId, 32) ||
    p.accountId === p.zoneId ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(p.databaseId) ||
    p.databaseId.startsWith("00000000") ||
    [PUBLIC_D1_DATABASE_ID, STAGING_D1_DATABASE_ID].includes(p.databaseId) ||
    !hex(p.repositorySha, 40) ||
    p.repositorySha !== env.KUMIRO_RELEASE_SHA ||
    !hex(p.schemaDigest, 64) ||
    !hex(p.adminAudience, 64) ||
    p.adminAudience !== env.ADMIN_ACCESS_AUD ||
    p.issuer !== env.ACCESS_TEAM_DOMAIN ||
    !/^[A-Za-z0-9:_@.-]{1,128}$/.test(p.subject) ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(p.email) ||
    p.email.length > 254 ||
    !/^[A-Za-z0-9:._-]{8,80}$/.test(p.approvalRef) ||
    !/^\d{10}$/.test(p.expiresAt) ||
    Number(p.expiresAt) <= now ||
    Number(p.expiresAt) > now + 1800 ||
    ![p.ownerDisplayName, p.orgName].every((s) => /^[ -~]{1,80}$/.test(s) && s === s.trim())
  )
    return null;
  return p;
}

// One D1 transaction. Fail the NOT NULL actor constraint if the receipt or
// empty-state invariants are not true inside the write transaction (no TOCTOU).
// The unique permanent completion ID further prevents replay after teardown.
async function createFirstOwner(db: D1Database, p: Plan, digest: string) {
  const now = new Date().toISOString(),
    user = createId("usr"),
    org = createId("org"),
    hid = "hid_" + crypto.randomUUID().replaceAll("-", "");
  const guard = db
    .prepare(
      `
    INSERT INTO platform_audit(id,actor,action,target,reason,created_at,idem,payload_hash)
    VALUES ('kumiro-first-owner-completed', CASE WHEN
      EXISTS(SELECT 1 FROM platform_audit WHERE id=? AND actor='release-operator' AND action='first-owner.approved' AND target=? AND idem=? AND payload_hash=?)
      AND EXISTS(SELECT 1 FROM permissions WHERE code='platform.admin')
      AND NOT EXISTS(SELECT 1 FROM human_users) AND NOT EXISTS(SELECT 1 FROM human_identities)
      AND NOT EXISTS(SELECT 1 FROM organizations) AND NOT EXISTS(SELECT 1 FROM platform_admins)
      AND unixepoch() < CAST(? AS INTEGER) AND unixepoch() >= CAST(? AS INTEGER)-1800
      AND (SELECT json_group_array(name) FROM (SELECT name FROM d1_migrations ORDER BY id))=?
      THEN 'kumiro-bootstrap' ELSE NULL END, 'first-owner.created', ?, ?, ?, 'first-owner-v1', ?)
  `,
    )
    .bind(
      "kumiro-receipt-" + digest,
      p.databaseId,
      digest,
      digest,
      p.expiresAt,
      p.expiresAt,
      JSON.stringify(migrations.map((m) => m[0])),
      hid,
      p.approvalRef,
      now,
      digest,
    );
  const stmts = [
    guard,
    db
      .prepare("INSERT INTO human_users(id,display_name,created_at) VALUES(?,?,?)")
      .bind(user, p.ownerDisplayName, now),
    db
      .prepare(
        "INSERT INTO organizations(id,name,status,created_by_user_id,created_at,updated_at) VALUES(?,?,'active',?,?,?)",
      )
      .bind(org, p.orgName, user, now, now),
    db
      .prepare(
        "INSERT INTO human_identities(id,issuer,email,subject,user_id,attestation_ref,status,created_at,updated_at) VALUES(?,?,?,?,?,?,'active',?,?)",
      )
      .bind(hid, p.issuer, p.email, p.subject, user, p.approvalRef, now, now),
    db.prepare("INSERT INTO platform_admins(email,created_at) VALUES(?,?)").bind(p.email, now),
  ];
  for (const template of ROLE_TEMPLATES) {
    const role = createId("role");
    stmts.push(
      db
        .prepare(
          "INSERT INTO roles(id,org_id,code,name,system_role,created_at) VALUES(?,?,?,?,1,?)",
        )
        .bind(role, org, template.code, template.name, now),
    );
    for (const perm of template.permissions)
      stmts.push(
        db
          .prepare("INSERT INTO role_permissions(org_id,role_id,permission_code) VALUES(?,?,?)")
          .bind(org, role, perm),
      );
  }
  await db.batch(stmts);
}

export function registerKumiroBootstrapRoutes(app: App): void {
  app.post(endpoint, async (c) => {
    const v = c.env as Env & Vars,
      req = c.req.raw,
      url = new URL(req.url);
    if (
      v.ENV !== "prod-kumiro" ||
      v.KUMIRO_FIRST_OWNER !== "enabled" ||
      v.STAGING_OPERATOR_BOOTSTRAP ||
      v.LOCAL_PRODUCT_FIXTURE ||
      url.origin !== brandUrls("prod-kumiro").API_URL ||
      url.pathname !== endpoint ||
      url.search
    )
      return reply(404, "NOT_FOUND");
    const conf = accessConfig({
      ACCESS_TEAM_DOMAIN: v.ACCESS_TEAM_DOMAIN,
      ACCESS_AUD: v.ADMIN_ACCESS_AUD,
    });
    // A13/H2: ACCESS_AUD (console Access app) is optional when running OAuth-only
    // (OAUTH_ENABLED === "1"). When configured, it must differ from ADMIN_ACCESS_AUD.
    const consoleAud = typeof v.ACCESS_AUD === "string" ? v.ACCESS_AUD.trim() : "";
    const oauthOnly = !consoleAud && v.OAUTH_ENABLED === "1";
    if (
      !conf ||
      (!consoleAud && !oauthOnly) ||
      (consoleAud.length > 0 && conf.audience === consoleAud) ||
      !v.KUMIRO_BOOTSTRAP_DIGEST ||
      !hex(v.KUMIRO_BOOTSTRAP_DIGEST, 64) ||
      !v.KUMIRO_RELEASE_SHA ||
      !hex(v.KUMIRO_RELEASE_SHA, 40) ||
      req.headers.has("origin")
    )
      return reply(403, "DENIED");
    const token = req.headers.get("cf-access-jwt-assertion");
    const who = token ? await verifyAccessJwt(token, conf).catch(() => null) : null;
    if (!who) return reply(401, "ACCESS_REQUIRED");
    if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? ""))
      return reply(415, "JSON_REQUIRED");
    const body = await limitedBody(req, 4096);
    if (body === null) return reply(413, "INVALID_PLAN");
    let plan;
    try {
      plan = planOf(JSON.parse(body), v, Math.floor(Date.now() / 1000));
    } catch {
      return reply(400, "INVALID_PLAN");
    }
    if (
      !plan ||
      who.issuer !== plan.issuer ||
      who.email !== plan.email ||
      who.subject !== plan.subject
    )
      return reply(403, "DENIED");
    const digest = await kumiroPlanDigest(plan);
    if (
      digest !== v.KUMIRO_BOOTSTRAP_DIGEST ||
      plan.schemaDigest !== (await sha256Hex(JSON.stringify(migrations))) ||
      !migrations.some(([n]) => n === "0023_kumiro_platform.sql")
    )
      return reply(403, "DENIED");
    try {
      await createFirstOwner(v.DB, plan, digest);
    } catch {
      return reply(409, "DATABASE_PRECONDITION_FAILED");
    }
    return reply(201, "FIRST_OWNER_CREATED");
  });
}
