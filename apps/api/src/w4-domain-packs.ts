import { createId, isId, sha256Hex } from "@ai-company/domain";
import type { Context, Hono } from "hono";
import { z } from "zod";
import {
  checkResourceLimit,
  denialBody,
  effectiveLimit,
  enforcementEnabled,
  resolveEntitlement,
} from "./entitlements";
import { randomHex } from "./gateway-auth";
import { readJsonObj } from "./push-queue";
import { recordRoomActivity } from "./room-access";
import { isUltraFlagEnabled, requireUltraFlag } from "./ultra-flags";
import { registerV10LiveDomainWorkflowRoutes } from "./v10-live-domain-workflows";
import { escapeCsvCell, recordSensitiveAuditIfEnabled } from "./w1-audit-log";
import { w2RoomAccess } from "./w2-room-access";
import { evaluateW7ResourceCreation } from "./w7-metering-billing";
import { enforceW7RoomRbacIfEnabled } from "./w7-team-enterprise-growth";
import {
  assertSafeWebhookUrl,
  resolveAndAssertSafeWebhookUrl,
  timingSafeEqualHex,
} from "./webhooks-route";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
  };
};

type Ctx = Context<AppEnv>;

const ROW_ID_RE = /^[a-z]+_[0-9a-f]{32}$/;

function makePackOpId(prefix: string): string {
  return `${prefix}_${randomHex(16)}`;
}

function jsonErr(
  c: Ctx,
  status: 400 | 401 | 402 | 403 | 404 | 409 | 500,
  code: string,
  message: string,
): Response {
  return c.json(
    {
      error: {
        code,
        message,
        request_id: c.get("requestId"),
      },
    },
    status,
  );
}

async function parseBody<T extends z.ZodTypeAny>(
  c: Ctx,
  schema: T,
): Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: Response }> {
  const raw = await readJsonObj(c);
  if (!raw) {
    return { ok: false, response: jsonErr(c, 400, "INVALID_INPUT", "Invalid JSON body.") };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Request body validation failed.",
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

function isHumanApprover(actor: { actorType: "human" | "employee"; role: string }): boolean {
  return actor.actorType === "human" && (actor.role === "owner" || actor.role === "approver");
}

function formatSrtTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},000`;
}

export function escapeSrtText(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/\n[ \t]*\n+/g, "\n")
    .replace(/\n(?:[ \t]*\n)+/g, "\n")
    .trim();
}

export function parseCsvRecords(csvText: string): string[][] {
  const input = csvText.startsWith("\uFEFF") ? csvText.slice(1) : csvText;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldQuoted = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0 && !fieldQuoted) {
      inQuotes = true;
      fieldQuoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      fieldQuoted = false;
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldQuoted = false;
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      fieldQuoted = false;
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error("Unterminated quoted CSV field.");
  }
  if (field.length > 0 || fieldQuoted || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

export function parseStrictCsvPriceCents(
  rawToken: string,
  mode: "cents" | "decimal",
): number | null {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  if (mode === "cents") {
    if (!/^\d{1,10}$/.test(trimmed)) return null;
    const cents = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(cents) && cents >= 0 ? cents : null;
  }
  if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(trimmed)) return null;
  const [wholeStr, fracStr = ""] = trimmed.split(".");
  const whole = Number.parseInt(wholeStr!, 10);
  const frac = Number.parseInt((fracStr + "00").slice(0, 2), 10);
  const totalCents = whole * 100 + frac;
  return Number.isSafeInteger(totalCents) && totalCents >= 0 ? totalCents : null;
}

function formatCentsToDecimal(priceCents: number): string {
  const safe = Math.max(0, Math.trunc(priceCents));
  const whole = Math.trunc(safe / 100);
  const frac = safe % 100;
  return `${whole}.${String(frac).padStart(2, "0")}`;
}

export function validateCitationUrl(rawUrl: string): { ok: true; url: string } | { ok: false } {
  if (typeof rawUrl !== "string") {
    return { ok: false };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length < 8 || trimmed.length > 2048) {
    return { ok: false };
  }
  if (/[\s\\<>]/.test(trimmed)) {
    return { ok: false };
  }
  if (!/^https?:\/\//i.test(trimmed) || /^https?:\/\/\//i.test(trimmed)) {
    return { ok: false };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false };
  }
  if (parsed.username || parsed.password) {
    return { ok: false };
  }
  const checkUrl = new URL(parsed.toString());
  checkUrl.protocol = "https:";
  const safe = assertSafeWebhookUrl(checkUrl.toString());
  if (!safe.ok) {
    return { ok: false };
  }
  return { ok: true, url: parsed.toString() };
}

export async function resolveAndValidateCitationUrl(
  rawUrl: string,
  dnsFetcher: typeof fetch = fetch,
): Promise<{ ok: true; url: string } | { ok: false }> {
  const checked = validateCitationUrl(rawUrl);
  if (!checked.ok) {
    return { ok: false };
  }
  const checkUrl = new URL(checked.url);
  checkUrl.protocol = "https:";
  const safe = await resolveAndAssertSafeWebhookUrl(checkUrl.toString(), dnsFetcher);
  if (!safe.ok) {
    return { ok: false };
  }
  return checked;
}

async function checkCitationUrlForEnv(
  env: Env,
  rawUrl: string,
): Promise<{ ok: true; url: string } | { ok: false }> {
  const customDnsFetcher = (env as Env & { CITATION_DNS_FETCHER?: typeof fetch })
    .CITATION_DNS_FETCHER;
  if (typeof customDnsFetcher === "function") {
    return resolveAndValidateCitationUrl(rawUrl, customDnsFetcher);
  }
  return validateCitationUrl(rawUrl);
}

function extractMarkdownToc(
  markdown: string,
): Array<{ level: number; text: string; slug: string }> {
  const toc: Array<{ level: number; text: string; slug: string }> = [];
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (!match) continue;
    const level = match[1]!.length;
    const text = match[2]!.trim();
    if (!text) continue;
    const slug = text
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-");
    toc.push({ level, text, slug: slug || `section-${toc.length + 1}` });
  }
  return toc;
}

function slugifyClientName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base.length >= 2 ? base : `client-${randomHex(4)}`;
}

function redactShareTokenRef(storedTokenHash: string | null): string | null {
  if (!storedTokenHash) return null;
  return `shr_****${storedTokenHash.slice(-6)}`;
}

// ---------- Zod Schemas ----------

const createStoryboardSchema = z.object({
  title: z.string().trim().min(1).max(200),
  scene_no: z.number().int().min(1).max(10_000),
  speaker: z.string().trim().max(120).optional().default(""),
  dialogue: z.string().trim().max(4000).optional().default(""),
  visual_note: z.string().trim().max(2000).optional().default(""),
  duration_sec: z.number().int().min(1).max(3600).optional().default(5),
});

const transitionStoryboardSchema = z.object({
  to_status: z.enum(["fact_checked", "approved", "exported"]),
});

const createCreatorAssetSchema = z.object({
  asset_type: z.enum(["image", "font", "audio", "video"]),
  title: z.string().trim().min(1).max(200),
  license_name: z.string().trim().min(1).max(120),
  license_url: z.string().trim().max(2048).nullable().optional(),
  asset_uri: z.string().trim().min(1).max(1000),
});

const createCommerceProductSchema = z.object({
  sku: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(200),
  locale: z.enum(["en", "vi", "ja"]).optional().default("en"),
  description: z.string().trim().max(4000).optional().default(""),
  price_cents: z.number().int().min(0).max(100_000_000),
  currency: z.string().trim().min(3).max(10).optional().default("USD"),
  image_url: z.string().trim().max(2048).nullable().optional(),
  publish_channel: z.enum(["shopify", "tiktok_shop", "custom"]).optional().default("shopify"),
});

const importCommerceCsvSchema = z.object({
  csv: z.string().min(1).max(200_000),
  locale: z.enum(["en", "vi", "ja"]).optional(),
  default_locale: z.enum(["en", "vi", "ja"]).optional(),
  publish_channel: z.enum(["shopify", "tiktok_shop", "custom"]).optional(),
});

const createResearchSourceSchema = z.object({
  claim_id: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(200),
  source_url: z.string().trim().min(1).max(2048),
  excerpt: z.string().trim().max(4000).optional().default(""),
});

const verifyResearchSourceSchema = z
  .object({
    status: z.enum(["verified", "disputed"]).optional(),
    verification_status: z.enum(["verified", "disputed"]).optional(),
  })
  .refine((v) => Boolean(v.status ?? v.verification_status), {
    message: "status must be 'verified' or 'disputed'.",
  });

const createResearchReportSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body_md: z.string().min(1).max(200_000),
  source_ids: z.array(z.string().trim().min(1)).max(90).optional().default([]),
});

const createSupportTicketSchema = z.object({
  channel: z.enum(["slack", "discord", "telegram", "line", "email", "web"]),
  requester_ref: z.string().trim().min(1).max(200),
  subject: z.string().trim().min(1).max(300),
  draft_reply: z.string().max(8000).optional().default(""),
  sla_due_at: z.string().trim().min(1).max(64).optional(),
  assigned_employee_id: z.string().trim().min(1).max(64).nullable().optional(),
});

const draftSupportTicketSchema = z.object({
  draft_reply: z.string().trim().min(1).max(8000),
});

const approveSupportTicketSchema = z.object({
  final_reply: z.string().trim().min(1).max(8000).optional(),
});

const createAgencyClientSchema = z.object({
  client_name: z.string().trim().min(1).max(120),
  client_slug: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}$/)
    .optional(),
  content_calendar: z.array(z.record(z.unknown())).max(100).optional().default([]),
});

const createRubricSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    max_score: z.number().int().min(1).max(1000),
    criteria: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(120),
          points: z.number().int().min(0).max(1000),
        }),
      )
      .min(1)
      .max(50),
  })
  .refine((v) => v.criteria.reduce((sum, c) => sum + c.points, 0) <= v.max_score, {
    message: "Sum of criteria points cannot exceed max_score.",
  });

const createSubmissionSchema = z.object({
  rubric_id: z.string().trim().min(1).max(80),
  learner_ref: z.string().trim().min(1).max(200),
  submission_text: z.string().trim().min(1).max(50_000),
  draft_score: z.number().int().min(0).nullable().optional(),
  draft_feedback: z.string().max(8000).optional().default(""),
});

const reviewSubmissionSchema = z
  .object({
    decision: z.enum(["approved", "returned"]).optional(),
    review_status: z.enum(["approved", "returned"]).optional(),
    draft_feedback: z.string().max(8000).optional(),
  })
  .refine((v) => Boolean(v.decision ?? v.review_status), {
    message: "decision must be 'approved' or 'returned'.",
  });

// ---------- Row interfaces ----------

interface StoryboardRow {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  scene_no: number;
  speaker: string;
  dialogue: string;
  visual_note: string;
  duration_sec: number;
  status: "draft" | "fact_checked" | "approved" | "exported";
  approved_by: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

interface CommerceProductRow {
  id: string;
  org_id: string;
  room_id: string;
  sku: string;
  title: string;
  locale: "en" | "vi" | "ja";
  description: string;
  price_cents: number;
  currency: string;
  image_url: string | null;
  publish_channel: "shopify" | "tiktok_shop" | "custom";
  publish_status: "draft" | "pending_approval" | "approved" | "published" | "rejected";
  approved_by: string | null;
  approved_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ResearchReportRow {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  toc_json: string;
  body_md: string;
  citation_count: number;
  status: string;
  created_at: string;
  updated_at: string;
}

interface SupportTicketRow {
  id: string;
  org_id: string;
  room_id: string;
  channel: string;
  requester_ref: string;
  subject: string;
  draft_reply: string;
  final_reply: string | null;
  approval_status: "pending" | "approved" | "rejected" | "sent";
  approved_by: string | null;
  sla_due_at: string;
  sla_breached: number;
  assigned_employee_id: string | null;
  created_at: string;
  updated_at: string;
}

interface AgencyClientRow {
  id: string;
  org_id: string;
  client_name: string;
  client_slug: string;
  workspace_room_id: string;
  content_calendar_json: string;
  report_share_token: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

interface RubricRow {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  max_score: number;
  criteria_json: string;
  created_by: string;
  created_at: string;
}

interface SubmissionRow {
  id: string;
  org_id: string;
  room_id: string;
  rubric_id: string;
  learner_ref: string;
  submission_text: string;
  draft_score: number | null;
  draft_feedback: string;
  review_status: "draft_graded" | "pending_review" | "approved" | "returned";
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
}

/** Registers Wave W4 domain-pack operational endpoints under `/orgs/:orgId/rooms/:roomId/pack-ops/...`. */
export function registerW4DomainPackRoutes(app: Hono<AppEnv>): void {
  registerV10LiveDomainWorkflowRoutes(app);
  const base = "/orgs/:orgId/rooms/:roomId/pack-ops";
  app.use(`${base}/*`, requireUltraFlag("W4_PACKS_ENGINE_ENABLED"));
  app.use(`${base}/creator/*`, requireUltraFlag("W4_PACK_CREATOR_ENABLED"));
  app.use(`${base}/commerce/*`, requireUltraFlag("W4_PACK_COMMERCE_ENABLED"));
  app.use(`${base}/research/*`, requireUltraFlag("W4_PACK_RESEARCH_ENABLED"));
  app.use(`${base}/support/*`, requireUltraFlag("W4_PACK_SUPPORT_ENABLED"));
  app.use(`${base}/agency/*`, requireUltraFlag("W4_PACK_AGENCY_ENABLED"));
  app.use(`${base}/education/*`, requireUltraFlag("W4_PACK_EDUCATION_ENABLED"));

  // =========================================================================
  // 1. CREATOR PACK
  // =========================================================================
  app.post(`${base}/creator/storyboards`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createStoryboardSchema);
    if (!body.ok) return body.response;

    const id = makePackOpId("csb");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_creator_storyboards (
         id, org_id, room_id, title, scene_no, speaker, dialogue, visual_note,
         duration_sec, status, approved_by, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.title,
        body.data.scene_no,
        body.data.speaker,
        body.data.dialogue,
        body.data.visual_note,
        body.data.duration_sec,
        actor.actorId,
        now,
        now,
      )
      .first<StoryboardRow>();

    await recordRoomActivity(c.env.DB, actor, "w4.creator.storyboard_created", id);
    return c.json({ ok: true, storyboard: row }, 201);
  });

  app.get(`${base}/creator/storyboards`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_creator_storyboards
       WHERE org_id = ? AND room_id = ?
       ORDER BY scene_no ASC, created_at ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<StoryboardRow>();

    return c.json({ ok: true, storyboards: results ?? [] });
  });

  app.post(`${base}/creator/storyboards/:id/transition`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Storyboard scene was not found.");
    }

    const body = await parseBody(c, transitionStoryboardSchema);
    if (!body.ok) return body.response;

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_creator_storyboards WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<StoryboardRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Storyboard scene was not found.");
    }

    const target = body.data.to_status;
    const allowedFrom: Record<typeof target, StoryboardRow["status"]> = {
      fact_checked: "draft",
      approved: "fact_checked",
      exported: "approved",
    };

    if (target === "approved" && !isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to approve a storyboard.",
      );
    }

    const requiredFrom = allowedFrom[target];
    if (existing.status !== requiredFrom) {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot transition storyboard from '${existing.status}' to '${target}'.`,
      );
    }

    const now = new Date().toISOString();
    const approvedBy = target === "approved" ? actor.actorId : null;
    const updated = await c.env.DB.prepare(
      `UPDATE w4_creator_storyboards
       SET status = ?,
           approved_by = COALESCE(?, approved_by),
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND status = ?
       RETURNING *`,
    )
      .bind(target, approvedBy, now, id, actor.orgId, actor.roomId, requiredFrom)
      .first<StoryboardRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Storyboard state changed concurrently.");
    }

    if (target === "approved") {
      await recordSensitiveAuditIfEnabled(c.env, {
        orgId: actor.orgId,
        actorType: "human",
        actorId: actor.actorId,
        category: "task.approval",
        action: "w4.creator.storyboard_approved",
        targetType: "w4_creator_storyboard",
        targetId: id,
        metadata: { room_id: actor.roomId },
      });
    }

    return c.json({ ok: true, storyboard: updated });
  });

  app.get(`${base}/creator/storyboards/export.srt`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_creator_storyboards
       WHERE org_id = ? AND room_id = ?
       ORDER BY scene_no ASC, created_at ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<StoryboardRow>();

    let cursorSec = 0;
    const blocks: string[] = [];
    const rows = results ?? [];
    for (let i = 0; i < rows.length; i += 1) {
      const scene = rows[i]!;
      const startTs = formatSrtTimestamp(cursorSec);
      cursorSec += Math.max(1, scene.duration_sec);
      const endTs = formatSrtTimestamp(cursorSec);
      const speaker = escapeSrtText(scene.speaker);
      const dialogue = escapeSrtText(scene.dialogue || scene.title);
      const text = speaker ? `${speaker}: ${dialogue}` : dialogue;
      blocks.push(`${i + 1}\n${startTs} --> ${endTs}\n${text}`);
    }

    const srt = blocks.join("\n\n") + (blocks.length > 0 ? "\n" : "");
    return new Response(srt, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": 'attachment; filename="storyboard.srt"',
      },
    });
  });

  app.post(`${base}/creator/assets`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createCreatorAssetSchema);
    if (!body.ok) return body.response;

    let normalizedLicenseUrl: string | null = null;
    if (body.data.license_url) {
      const checked = await checkCitationUrlForEnv(c.env, body.data.license_url);
      if (!checked.ok) {
        return jsonErr(c, 400, "INVALID_INPUT", "Invalid license_url.");
      }
      normalizedLicenseUrl = checked.url;
    }

    const id = makePackOpId("cas");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_creator_assets (
         id, org_id, room_id, asset_type, title, license_name, license_url, asset_uri, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.asset_type,
        body.data.title,
        body.data.license_name,
        normalizedLicenseUrl,
        body.data.asset_uri,
        actor.actorId,
        now,
      )
      .first();

    return c.json({ ok: true, asset: row }, 201);
  });

  app.get(`${base}/creator/assets`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_creator_assets
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all();

    return c.json({ ok: true, assets: results ?? [] });
  });

  // =========================================================================
  // 2. COMMERCE PACK
  // =========================================================================
  app.post(`${base}/commerce/products`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createCommerceProductSchema);
    if (!body.ok) return body.response;

    let normalizedImageUrl: string | null = null;
    if (body.data.image_url) {
      const checkedImg = await checkCitationUrlForEnv(c.env, body.data.image_url);
      if (!checkedImg.ok) {
        return jsonErr(
          c,
          400,
          "INVALID_INPUT",
          "Product image_url must be a public HTTP/HTTPS URL.",
        );
      }
      normalizedImageUrl = checkedImg.url;
    }

    const id = makePackOpId("cpr");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_commerce_products (
         id, org_id, room_id, sku, title, locale, description, price_cents, currency,
         image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, ?, ?)
       ON CONFLICT(org_id, room_id, sku, locale) DO UPDATE SET
         title = excluded.title,
         description = excluded.description,
         price_cents = excluded.price_cents,
         currency = excluded.currency,
         image_url = excluded.image_url,
         publish_channel = excluded.publish_channel,
         publish_status = 'draft',
         approved_by = NULL,
         approved_at = NULL,
         published_at = NULL,
         updated_at = excluded.updated_at
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.sku,
        body.data.title,
        body.data.locale,
        body.data.description,
        body.data.price_cents,
        body.data.currency.toUpperCase(),
        normalizedImageUrl,
        body.data.publish_channel,
        now,
        now,
      )
      .first<CommerceProductRow>();

    return c.json({ ok: true, product: row }, 201);
  });

  app.post(`${base}/commerce/products/import-csv`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, importCommerceCsvSchema);
    if (!body.ok) return body.response;

    let parsedRows: string[][];
    try {
      parsedRows = parseCsvRecords(body.data.csv);
    } catch (error) {
      return jsonErr(
        c,
        400,
        "INVALID_CSV",
        error instanceof Error ? error.message : "Malformed CSV.",
      );
    }

    if (parsedRows.length < 2) {
      return jsonErr(
        c,
        400,
        "INVALID_CSV",
        "CSV must contain a header row and at least one product row.",
      );
    }
    if (parsedRows.length > 201) {
      return jsonErr(c, 400, "INVALID_CSV", "CSV import is limited to 200 products per batch.");
    }

    const headers = parsedRows[0]!.map((h) => h.trim().toLowerCase());
    const firstColIndex = (...names: string[]): number => {
      for (const name of names) {
        const idx = headers.indexOf(name);
        if (idx !== -1) return idx;
      }
      return -1;
    };
    const skuPrimaryIdx = firstColIndex("sku", "variant sku");
    const handleIdx = headers.indexOf("handle");
    const titleIdx = firstColIndex("title", "product name");
    const priceCentsIdx = firstColIndex("price_cents");
    const decimalPriceIdx = firstColIndex("price", "variant price");
    if (
      (skuPrimaryIdx === -1 && handleIdx === -1) ||
      titleIdx === -1 ||
      (priceCentsIdx === -1 && decimalPriceIdx === -1)
    ) {
      return jsonErr(
        c,
        400,
        "INVALID_CSV",
        "CSV header must include SKU ('sku'/'variant sku'/'handle'), Title ('title'/'product name'), and Price ('price_cents'/'price'/'variant price').",
      );
    }
    const descIdx = firstColIndex("description", "body (html)");
    const currencyIdx = firstColIndex("currency", "variant currency");
    const imageIdx = firstColIndex("image_url", "image src", "image url");
    const localeIdx = firstColIndex("locale");
    const channelIdx = firstColIndex("publish_channel", "publish channel", "channel");

    const fallbackLocale: "en" | "vi" | "ja" = body.data.default_locale ?? body.data.locale ?? "en";
    const autoDetectedChannel: "shopify" | "tiktok_shop" = headers.includes("variant sku")
      ? "shopify"
      : headers.includes("product name")
        ? "tiktok_shop"
        : "shopify";
    const fallbackChannel: "shopify" | "tiktok_shop" | "custom" =
      body.data.publish_channel ?? autoDetectedChannel;

    const now = new Date().toISOString();
    const statements: D1PreparedStatement[] = [];
    const importedSkus: string[] = [];
    const importedLocaleSet = new Set<string>();

    for (let r = 1; r < parsedRows.length; r += 1) {
      const cols = parsedRows[r]!;
      const primarySku = skuPrimaryIdx !== -1 ? (cols[skuPrimaryIdx] ?? "").trim() : "";
      const fallbackHandle = handleIdx !== -1 ? (cols[handleIdx] ?? "").trim() : "";
      const sku = primarySku || fallbackHandle;
      const title = (cols[titleIdx] ?? "").trim();

      const useCentsMode =
        priceCentsIdx !== -1 &&
        (decimalPriceIdx === -1 || (cols[priceCentsIdx] ?? "").trim().length > 0);
      const rawPriceToken = useCentsMode
        ? (cols[priceCentsIdx] ?? "").trim()
        : (cols[decimalPriceIdx] ?? "").trim();
      if (!rawPriceToken) {
        return jsonErr(c, 400, "INVALID_CSV", `Missing price at CSV row ${r + 1}.`);
      }
      const rawPriceCents = parseStrictCsvPriceCents(
        rawPriceToken,
        useCentsMode ? "cents" : "decimal",
      );
      if (rawPriceCents === null) {
        return jsonErr(c, 400, "INVALID_CSV", `Invalid price at CSV row ${r + 1}.`);
      }

      const description = descIdx !== -1 ? (cols[descIdx] ?? "").trim() : "";
      const currency =
        currencyIdx !== -1 && (cols[currencyIdx] ?? "").trim().length >= 3
          ? (cols[currencyIdx] ?? "").trim().toUpperCase().slice(0, 10)
          : "USD";
      const rawImageUrl =
        imageIdx !== -1 && (cols[imageIdx] ?? "").trim().length > 0
          ? (cols[imageIdx] ?? "").trim()
          : null;

      let normalizedImageUrl: string | null = null;
      if (rawImageUrl) {
        const checkedImg = await checkCitationUrlForEnv(c.env, rawImageUrl);
        if (!checkedImg.ok) {
          return jsonErr(c, 400, "INVALID_CSV", `Invalid image_url at CSV row ${r + 1}.`);
        }
        normalizedImageUrl = checkedImg.url;
      }

      let rowLocale: "en" | "vi" | "ja" = fallbackLocale;
      if (localeIdx !== -1 && (cols[localeIdx] ?? "").trim().length > 0) {
        const candidateLocale = (cols[localeIdx] ?? "").trim().toLowerCase();
        if (candidateLocale !== "en" && candidateLocale !== "vi" && candidateLocale !== "ja") {
          return jsonErr(c, 400, "INVALID_CSV", `Invalid locale at CSV row ${r + 1}.`);
        }
        rowLocale = candidateLocale;
      }

      let rowChannel: "shopify" | "tiktok_shop" | "custom" = fallbackChannel;
      if (channelIdx !== -1 && (cols[channelIdx] ?? "").trim().length > 0) {
        const candidateChannel = (cols[channelIdx] ?? "").trim().toLowerCase();
        if (
          candidateChannel !== "shopify" &&
          candidateChannel !== "tiktok_shop" &&
          candidateChannel !== "custom"
        ) {
          return jsonErr(c, 400, "INVALID_CSV", `Invalid publish_channel at CSV row ${r + 1}.`);
        }
        rowChannel = candidateChannel;
      }

      if (!sku || sku.length > 100 || !title || title.length > 200) {
        return jsonErr(c, 400, "INVALID_CSV", `Invalid sku or title at CSV row ${r + 1}.`);
      }

      const id = makePackOpId("cpr");
      importedSkus.push(sku);
      importedLocaleSet.add(rowLocale);
      statements.push(
        c.env.DB.prepare(
          `INSERT INTO w4_commerce_products (
             id, org_id, room_id, sku, title, locale, description, price_cents, currency,
             image_url, publish_channel, publish_status, approved_by, approved_at, published_at,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', NULL, NULL, NULL, ?, ?)
           ON CONFLICT(org_id, room_id, sku, locale) DO UPDATE SET
             title = excluded.title,
             description = excluded.description,
             price_cents = excluded.price_cents,
             currency = excluded.currency,
             image_url = excluded.image_url,
             publish_channel = excluded.publish_channel,
             publish_status = 'draft',
             approved_by = NULL,
             approved_at = NULL,
             published_at = NULL,
             updated_at = excluded.updated_at`,
        ).bind(
          id,
          actor.orgId,
          actor.roomId,
          sku,
          title,
          rowLocale,
          description,
          rawPriceCents,
          currency,
          normalizedImageUrl,
          rowChannel,
          now,
          now,
        ),
      );
    }

    await c.env.DB.batch(statements);
    const importedLocales = Array.from(importedLocaleSet);
    const localePlaceholders = importedLocales.map(() => "?").join(", ");
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products
       WHERE org_id = ? AND room_id = ? AND locale IN (${localePlaceholders})
       ORDER BY updated_at DESC, sku ASC, locale ASC
       LIMIT 200`,
    )
      .bind(actor.orgId, actor.roomId, ...importedLocales)
      .all<CommerceProductRow>();

    return c.json(
      {
        ok: true,
        imported_count: importedSkus.length,
        products: results ?? [],
      },
      201,
    );
  });

  app.get(`${base}/commerce/products`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products
       WHERE org_id = ? AND room_id = ?
       ORDER BY updated_at DESC
       LIMIT 500`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<CommerceProductRow>();

    return c.json({ ok: true, products: results ?? [] });
  });

  app.post(`${base}/commerce/products/:id/request-approval`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }
    if (existing.publish_status !== "draft" && existing.publish_status !== "rejected") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot request approval from '${existing.publish_status}'.`,
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_commerce_products
       SET publish_status = 'pending_approval', updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND publish_status IN ('draft', 'rejected')
       RETURNING *`,
    )
      .bind(now, id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Product state changed concurrently.");
    }
    return c.json({ ok: true, product: updated });
  });

  app.post(`${base}/commerce/products/:id/approve`, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to approve catalog publishing.",
      );
    }

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }
    if (existing.publish_status !== "draft" && existing.publish_status !== "pending_approval") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot approve product in '${existing.publish_status}' status.`,
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_commerce_products
       SET publish_status = 'approved',
           approved_by = ?,
           approved_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND publish_status IN ('draft', 'pending_approval')
       RETURNING *`,
    )
      .bind(actor.actorId, now, now, id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Product state changed concurrently.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.commerce.product_approved",
      targetType: "w4_commerce_product",
      targetId: id,
      metadata: {
        room_id: actor.roomId,
        sku: updated.sku,
        approval_gate_flag: isUltraFlagEnabled(c.env, "W4_COMMERCE_APPROVAL_GATE_ENABLED"),
      },
    });

    return c.json({ ok: true, product: updated });
  });

  app.post(`${base}/commerce/products/:id/publish`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Product was not found.");
    }

    // Mandatory human approval gate: NEVER publish unapproved products even if W4_COMMERCE_APPROVAL_GATE_ENABLED="0".
    if (existing.publish_status !== "approved" || !existing.approved_by) {
      return jsonErr(
        c,
        409,
        "APPROVAL_REQUIRED",
        "Product must be approved by a human owner or approver before publishing.",
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_commerce_products
       SET publish_status = 'published',
           published_at = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND publish_status = 'approved'
       RETURNING *`,
    )
      .bind(now, now, id, actor.orgId, actor.roomId)
      .first<CommerceProductRow>();

    if (!updated) {
      return jsonErr(
        c,
        409,
        "APPROVAL_REQUIRED",
        "Product must remain in 'approved' state to publish.",
      );
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.commerce.product_published",
      targetType: "w4_commerce_product",
      targetId: id,
      metadata: {
        room_id: actor.roomId,
        channel: updated.publish_channel,
        approval_gate_flag: isUltraFlagEnabled(c.env, "W4_COMMERCE_APPROVAL_GATE_ENABLED"),
      },
    });

    return c.json({ ok: true, product: updated });
  });

  app.get(`${base}/commerce/products/export.csv`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const channelParam = c.req.query("channel") ?? "shopify";
    if (channelParam !== "shopify" && channelParam !== "tiktok_shop") {
      return jsonErr(c, 400, "INVALID_INPUT", "channel must be 'shopify' or 'tiktok_shop'.");
    }

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_commerce_products
       WHERE org_id = ? AND room_id = ?
       ORDER BY updated_at DESC, sku ASC, locale ASC
       LIMIT 500`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<CommerceProductRow>();

    const rows = results ?? [];
    const lines: string[] = [];

    if (channelParam === "shopify") {
      lines.push(
        [
          "Handle",
          "Title",
          "Body (HTML)",
          "Variant SKU",
          "Variant Price",
          "Variant Currency",
          "Image Src",
          "Locale",
          "Publish Channel",
          "Status",
        ]
          .map(escapeCsvCell)
          .join(","),
      );
      for (const p of rows) {
        lines.push(
          [
            p.sku.toLowerCase(),
            p.title,
            p.description,
            p.sku,
            formatCentsToDecimal(p.price_cents),
            p.currency,
            p.image_url ?? "",
            p.locale,
            p.publish_channel,
            p.publish_status,
          ]
            .map(escapeCsvCell)
            .join(","),
        );
      }
    } else {
      lines.push(
        [
          "SKU",
          "Product Name",
          "Description",
          "Price",
          "Currency",
          "Image URL",
          "Locale",
          "Publish Channel",
          "Status",
        ]
          .map(escapeCsvCell)
          .join(","),
      );
      for (const p of rows) {
        lines.push(
          [
            p.sku,
            p.title,
            p.description,
            formatCentsToDecimal(p.price_cents),
            p.currency,
            p.image_url ?? "",
            p.locale,
            p.publish_channel,
            p.publish_status,
          ]
            .map(escapeCsvCell)
            .join(","),
        );
      }
    }

    return new Response(`${lines.join("\n")}\n`, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="products-${channelParam}.csv"`,
      },
    });
  });

  // =========================================================================
  // 3. RESEARCH PACK
  // =========================================================================
  app.post(`${base}/research/sources`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createResearchSourceSchema);
    if (!body.ok) return body.response;

    const checked = await checkCitationUrlForEnv(c.env, body.data.source_url);
    if (!checked.ok) {
      return jsonErr(
        c,
        400,
        "INVALID_CITATION_URL",
        "Citation URL must be a valid public http:// or https:// URL.",
      );
    }

    const id = makePackOpId("rsrc");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_research_sources (
         id, org_id, room_id, claim_id, title, source_url, excerpt,
         verification_status, verified_by, verified_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unverified', NULL, NULL, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.claim_id,
        body.data.title,
        checked.url,
        body.data.excerpt,
        now,
      )
      .first();

    return c.json({ ok: true, source: row }, 201);
  });

  app.get(`${base}/research/sources`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_research_sources
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all();

    return c.json({ ok: true, sources: results ?? [] });
  });

  app.post(`${base}/research/sources/:id/verify`, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to verify research citations.",
      );
    }

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Research source was not found.");
    }

    const body = await parseBody(c, verifyResearchSourceSchema);
    if (!body.ok) return body.response;

    const nextStatus = (body.data.status ?? body.data.verification_status)!;
    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_research_sources
       SET verification_status = ?, verified_by = ?, verified_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ?
       RETURNING *`,
    )
      .bind(nextStatus, actor.actorId, now, id, actor.orgId, actor.roomId)
      .first();

    if (!updated) {
      return jsonErr(c, 404, "NOT_FOUND", "Research source was not found.");
    }

    return c.json({ ok: true, source: updated });
  });

  app.post(`${base}/research/reports`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createResearchReportSchema);
    if (!body.ok) return body.response;

    const uniqueIds = Array.from(new Set(body.data.source_ids));
    if (uniqueIds.length === 0) {
      return jsonErr(
        c,
        409,
        "CITATIONS_REQUIRED",
        "Research report requires at least one verified citation source in this room.",
      );
    }

    const placeholders = uniqueIds.map(() => "?").join(", ");
    const { results: verifiedSources } = await c.env.DB.prepare(
      `SELECT id FROM w4_research_sources
       WHERE org_id = ? AND room_id = ? AND verification_status = 'verified'
         AND id IN (${placeholders})`,
    )
      .bind(actor.orgId, actor.roomId, ...uniqueIds)
      .all<{ id: string }>();

    const verifiedCount = (verifiedSources ?? []).length;
    if (verifiedCount === 0 || verifiedCount !== uniqueIds.length) {
      return jsonErr(
        c,
        409,
        "CITATIONS_REQUIRED",
        "All cited source_ids must belong to this room and have 'verified' status.",
      );
    }

    const toc = extractMarkdownToc(body.data.body_md);
    const id = makePackOpId("rrpt");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_research_reports (
         id, org_id, room_id, title, toc_json, body_md, citation_count, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'verified', ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.title,
        JSON.stringify(toc),
        body.data.body_md,
        verifiedCount,
        now,
        now,
      )
      .first<ResearchReportRow>();

    return c.json(
      {
        ok: true,
        citations_enforced: true,
        report: row ? { ...row, toc } : null,
      },
      201,
    );
  });

  app.get(`${base}/research/reports`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_research_reports
       WHERE org_id = ? AND room_id = ?
       ORDER BY updated_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<ResearchReportRow>();

    const reports = (results ?? []).map((row) => {
      let toc: unknown;
      try {
        toc = JSON.parse(row.toc_json);
      } catch {
        toc = [];
      }
      return { ...row, toc };
    });

    return c.json({ ok: true, reports });
  });

  // =========================================================================
  // 4. SUPPORT PACK
  // =========================================================================
  app.post(`${base}/support/tickets`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createSupportTicketSchema);
    if (!body.ok) return body.response;

    if (body.data.assigned_employee_id) {
      if (!isId(body.data.assigned_employee_id, "emp")) {
        return jsonErr(c, 404, "NOT_FOUND", "Assigned employee was not found.");
      }
      const emp = await c.env.DB.prepare(
        `SELECT id FROM employees WHERE org_id = ? AND id = ? AND status = 'active' LIMIT 1`,
      )
        .bind(actor.orgId, body.data.assigned_employee_id)
        .first<{ id: string }>();
      if (!emp) {
        return jsonErr(
          c,
          404,
          "NOT_FOUND",
          "Assigned employee was not found in this organization.",
        );
      }
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let slaDueIso = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    if (body.data.sla_due_at) {
      const parsedMs = Date.parse(body.data.sla_due_at);
      if (!Number.isFinite(parsedMs)) {
        return jsonErr(c, 400, "INVALID_INPUT", "sla_due_at must be a valid ISO timestamp.");
      }
      slaDueIso = new Date(parsedMs).toISOString();
    }
    const slaBreached = Date.parse(slaDueIso) <= nowMs ? 1 : 0;

    const id = makePackOpId("stkt");
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_support_tickets (
         id, org_id, room_id, channel, requester_ref, subject, draft_reply, final_reply,
         approval_status, approved_by, sla_due_at, sla_breached, assigned_employee_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.channel,
        body.data.requester_ref,
        body.data.subject,
        body.data.draft_reply,
        slaDueIso,
        slaBreached,
        body.data.assigned_employee_id ?? null,
        nowIso,
        nowIso,
      )
      .first<SupportTicketRow>();

    return c.json({ ok: true, ticket: row }, 201);
  });

  app.get(`${base}/support/tickets`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const nowIso = new Date().toISOString();
    await c.env.DB.prepare(
      `UPDATE w4_support_tickets
       SET sla_breached = 1, updated_at = ?
       WHERE org_id = ? AND room_id = ? AND sla_breached = 0
         AND approval_status != 'sent' AND sla_due_at <= ?`,
    )
      .bind(nowIso, actor.orgId, actor.roomId, nowIso)
      .run();

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_support_tickets
       WHERE org_id = ? AND room_id = ?
       ORDER BY sla_due_at ASC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<SupportTicketRow>();

    return c.json({ ok: true, tickets: results ?? [] });
  });

  app.post(`${base}/support/tickets/:id/draft`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }

    const body = await parseBody(c, draftSupportTicketSchema);
    if (!body.ok) return body.response;

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_support_tickets WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }
    if (existing.approval_status !== "pending" && existing.approval_status !== "rejected") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot update draft when ticket is '${existing.approval_status}'.`,
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_support_tickets
       SET draft_reply = ?,
           approval_status = 'pending',
           approved_by = NULL,
           final_reply = NULL,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND approval_status IN ('pending', 'rejected')
       RETURNING *`,
    )
      .bind(body.data.draft_reply, now, id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Support ticket state changed concurrently.");
    }
    return c.json({ ok: true, ticket: updated });
  });

  app.post(`${base}/support/tickets/:id/approve`, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to approve support replies.",
      );
    }

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }

    const raw = await readJsonObj(c);
    const parsed = approveSupportTicketSchema.safeParse(raw ?? {});
    if (!parsed.success) {
      return jsonErr(
        c,
        400,
        "INVALID_INPUT",
        parsed.error.issues[0]?.message ?? "Invalid approval payload.",
      );
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_support_tickets WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }
    if (existing.approval_status !== "pending") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot approve ticket in '${existing.approval_status}' status.`,
      );
    }

    const finalReply = (parsed.data.final_reply ?? existing.draft_reply).trim();
    if (!finalReply) {
      return jsonErr(c, 400, "INVALID_INPUT", "final_reply or non-empty draft_reply is required.");
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_support_tickets
       SET final_reply = ?,
           approval_status = 'approved',
           approved_by = ?,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND approval_status = 'pending'
       RETURNING *`,
    )
      .bind(finalReply, actor.actorId, now, id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Support ticket state changed concurrently.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.support.reply_approved",
      targetType: "w4_support_ticket",
      targetId: id,
      metadata: { room_id: actor.roomId, channel: updated.channel },
    });

    return c.json({ ok: true, ticket: updated });
  });

  app.post(`${base}/support/tickets/:id/reject`, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to reject support replies.",
      );
    }

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_support_tickets WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Support ticket was not found.");
    }
    if (existing.approval_status !== "pending") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot reject ticket in '${existing.approval_status}' status.`,
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_support_tickets
       SET approval_status = 'rejected',
           approved_by = ?,
           final_reply = NULL,
           updated_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND approval_status = 'pending'
       RETURNING *`,
    )
      .bind(actor.actorId, now, id, actor.orgId, actor.roomId)
      .first<SupportTicketRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Support ticket state changed concurrently.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: "w4.support.reply_rejected",
      targetType: "w4_support_ticket",
      targetId: id,
      metadata: { room_id: actor.roomId, channel: updated.channel },
    });

    return c.json({ ok: true, ticket: updated });
  });

  // =========================================================================
  // 5. AGENCY PACK
  // =========================================================================
  app.post(`${base}/agency/clients`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    if (actor.actorType !== "human") {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Only human operators may provision isolated client workspaces.",
      );
    }
    const w7Rbac = await enforceW7RoomRbacIfEnabled(
      c.env,
      actor.orgId,
      actor.actorId,
      actor.roomId,
      "room.create",
    );
    if (!w7Rbac.allow) {
      return jsonErr(
        c,
        403,
        w7Rbac.reason,
        "Role is not permitted to provision isolated client workspace rooms.",
      );
    }

    const body = await parseBody(c, createAgencyClientSchema);
    if (!body.ok) return body.response;

    const clientSlug = body.data.client_slug ?? slugifyClientName(body.data.client_name);
    const workspaceRoomId = createId("room");
    const clientId = makePackOpId("agcl");
    const roomName = `Client: ${body.data.client_name}`.slice(0, 120);
    const reportViewCode = `shr_${randomHex(16)}`;
    const shareCodeHash = await sha256Hex(reportViewCode);
    const now = new Date().toISOString();

    const conflict = await c.env.DB.prepare(
      `SELECT id FROM w4_agency_clients WHERE org_id = ? AND client_slug = ? LIMIT 1`,
    )
      .bind(actor.orgId, clientSlug)
      .first<{ id: string }>();
    if (conflict) {
      return jsonErr(c, 409, "CLIENT_SLUG_TAKEN", "A client with this slug already exists.");
    }

    const useW7Entitlements = isUltraFlagEnabled(c.env, "W7_ENTITLEMENTS_V2_ENABLED");
    let roomLimit: number | null;
    if (useW7Entitlements) {
      const w7Eval = await evaluateW7ResourceCreation(c.env, actor.orgId, "rooms");
      if (!w7Eval.allow) {
        return c.json(
          {
            ...w7Eval,
            error: {
              code: w7Eval.code,
              message:
                w7Eval.code === "ORG_ABUSE_LOCKED"
                  ? "Organization billing is locked for abuse."
                  : "Plan limit reached for rooms. Upgrade required.",
              request_id: c.get("requestId"),
            },
          },
          w7Eval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
        );
      }
      roomLimit = w7Eval.limit;
    } else {
      const preQuota = await checkResourceLimit(c.env, actor.orgId, "rooms");
      if (preQuota) {
        return c.json(denialBody(c.get("requestId"), preQuota), 402);
      }
      const plan = enforcementEnabled(c.env) ? await resolveEntitlement(c.env, actor.orgId) : null;
      roomLimit = plan ? effectiveLimit(plan, "rooms") : null;
    }
    const roomInsert = await c.env.DB.prepare(
      `INSERT INTO rooms (id, org_id, name, department_id, status, created_at)
       SELECT ?, id, ?, NULL, 'active', ?
       FROM organizations
       WHERE id = ? AND status = 'active'
         AND (? IS NULL OR (SELECT COUNT(*) FROM rooms WHERE org_id = ? AND status = 'active') < ?)`,
    )
      .bind(workspaceRoomId, roomName, now, actor.orgId, roomLimit, actor.orgId, roomLimit)
      .run();
    if ((roomInsert.meta?.changes ?? 0) === 0) {
      if (useW7Entitlements) {
        const reEval = await evaluateW7ResourceCreation(c.env, actor.orgId, "rooms");
        if (!reEval.allow) {
          return c.json(
            {
              ...reEval,
              error: {
                code: reEval.code,
                message:
                  reEval.code === "ORG_ABUSE_LOCKED"
                    ? "Organization billing is locked for abuse."
                    : "Plan limit reached for rooms. Upgrade required.",
                request_id: c.get("requestId"),
              },
            },
            reEval.code === "ORG_ABUSE_LOCKED" ? 403 : 402,
          );
        }
        return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
      }
      const quota = enforcementEnabled(c.env)
        ? await checkResourceLimit(c.env, actor.orgId, "rooms")
        : null;
      if (quota) {
        return c.json(denialBody(c.get("requestId"), quota), 402);
      }
      return jsonErr(c, 404, "NOT_FOUND", "Organization was not found.");
    }

    try {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT INTO room_roles (org_id, room_id, actor_type, actor_id, role)
           SELECT r.org_id, r.id, 'human', ?, 'member'
           FROM rooms r
           JOIN organizations o ON o.id = r.org_id
           WHERE r.org_id = ? AND r.id = ? AND o.created_by_user_id <> ?`,
        ).bind(actor.actorId, actor.orgId, workspaceRoomId, actor.actorId),
        c.env.DB.prepare(
          `INSERT INTO w4_agency_clients (
             id, org_id, hub_room_id, client_name, client_slug, workspace_room_id, content_calendar_json,
             report_share_token, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        ).bind(
          clientId,
          actor.orgId,
          actor.roomId,
          body.data.client_name,
          clientSlug,
          workspaceRoomId,
          JSON.stringify(body.data.content_calendar),
          shareCodeHash,
          now,
          now,
        ),
      ]);
    } catch (error) {
      await c.env.DB.prepare(`DELETE FROM rooms WHERE id = ? AND org_id = ?`)
        .bind(workspaceRoomId, actor.orgId)
        .run()
        .catch(() => undefined);
      const msg = error instanceof Error ? error.message : String(error);
      if (/UNIQUE constraint failed/i.test(msg)) {
        return jsonErr(c, 409, "CLIENT_SLUG_TAKEN", "A client with this slug already exists.");
      }
      throw error;
    }

    const reportShareUrl = `/orgs/${actor.orgId}/rooms/${actor.roomId}/pack-ops/agency/clients/${clientId}/report-preview?code=${encodeURIComponent(reportViewCode)}`;

    return c.json(
      {
        ok: true,
        client: {
          id: clientId,
          org_id: actor.orgId,
          hub_room_id: actor.roomId,
          client_name: body.data.client_name,
          client_slug: clientSlug,
          workspace_room_id: workspaceRoomId,
          content_calendar: body.data.content_calendar,
          report_share_ref: redactShareTokenRef(shareCodeHash),
          has_report_share: true,
          status: "active",
          created_at: now,
          updated_at: now,
        },
        report_view_code: reportViewCode,
        report_share_url: reportShareUrl,
        workspace_room: {
          id: workspaceRoomId,
          org_id: actor.orgId,
          name: roomName,
          status: "active",
          created_at: now,
        },
      },
      201,
    );
  });

  app.get(`${base}/agency/clients`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const orgMembership =
      actor.actorType === "human"
        ? await c.env.DB.prepare(
            `SELECT o.created_by_user_id AS owner,
                    (SELECT h.role FROM organization_human_memberships h
                     WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active' LIMIT 1) AS org_role
             FROM organizations o WHERE o.id = ? LIMIT 1`,
          )
            .bind(actor.actorId, actor.orgId)
            .first<{ owner: string; org_role: string | null }>()
        : null;
    const isOrgAdmin =
      actor.actorType === "human" &&
      Boolean(
        orgMembership &&
        (orgMembership.owner === actor.actorId ||
          orgMembership.org_role === "owner" ||
          orgMembership.org_role === "admin"),
      );

    const { results } = await (
      isOrgAdmin
        ? c.env.DB.prepare(
            `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                    c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
             FROM w4_agency_clients c
             WHERE c.org_id = ? AND (c.hub_room_id = ? OR c.workspace_room_id = ?)
             ORDER BY c.updated_at DESC
             LIMIT 100`,
          ).bind(actor.orgId, actor.roomId, actor.roomId)
        : actor.actorType === "human"
          ? c.env.DB.prepare(
              `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                      c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
               FROM w4_agency_clients c
               WHERE c.org_id = ?
                 AND (
                   c.workspace_room_id = ?
                   OR (
                     c.hub_room_id = ?
                     AND EXISTS (
                       SELECT 1 FROM room_roles rr
                       WHERE rr.org_id = c.org_id
                         AND rr.room_id = c.workspace_room_id
                         AND rr.actor_type = 'human'
                         AND rr.actor_id = ?
                     )
                   )
                 )
               ORDER BY c.updated_at DESC
               LIMIT 100`,
            ).bind(actor.orgId, actor.roomId, actor.roomId, actor.actorId)
          : c.env.DB.prepare(
              `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                      c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
               FROM w4_agency_clients c
               WHERE c.org_id = ? AND c.workspace_room_id = ?
               ORDER BY c.updated_at DESC
               LIMIT 100`,
            ).bind(actor.orgId, actor.roomId)
    ).all<AgencyClientRow & { hub_room_id?: string | null }>();

    const clients = (results ?? []).map((row) => {
      let contentCalendar: unknown;
      try {
        contentCalendar = JSON.parse(row.content_calendar_json);
      } catch {
        contentCalendar = [];
      }
      return {
        id: row.id,
        org_id: row.org_id,
        hub_room_id: row.hub_room_id ?? null,
        client_name: row.client_name,
        client_slug: row.client_slug,
        workspace_room_id: row.workspace_room_id,
        content_calendar: contentCalendar,
        report_share_ref: redactShareTokenRef(row.report_share_token),
        has_report_share: Boolean(row.report_share_token),
        status: row.status,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    });

    return c.json({ ok: true, clients });
  });

  app.get(`${base}/agency/clients/:clientId/report-preview`, async (c) => {
    const orgId = c.req.param("orgId");
    const roomId = c.req.param("roomId");
    const clientId = c.req.param("clientId");
    if (!isId(orgId, "org") || !isId(roomId, "room") || !ROW_ID_RE.test(clientId)) {
      return jsonErr(c, 404, "NOT_FOUND", "Agency client report was not found.");
    }

    const viewCode = (c.req.query("code") ?? c.req.header("x-report-view-code") ?? "").trim();
    if (viewCode.length > 0) {
      const row = await c.env.DB.prepare(
        `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
         FROM w4_agency_clients c
         JOIN organizations o ON o.id = c.org_id AND o.status = 'active'
         WHERE c.id = ? AND c.org_id = ? AND (c.hub_room_id = ? OR c.workspace_room_id = ?)
         LIMIT 1`,
      )
        .bind(clientId, orgId, roomId, roomId)
        .first<AgencyClientRow & { hub_room_id?: string | null }>();
      if (!row || !row.report_share_token) {
        return jsonErr(c, 404, "NOT_FOUND", "Agency client report was not found.");
      }
      const candidateHash = await sha256Hex(viewCode);
      if (!timingSafeEqualHex(candidateHash, row.report_share_token.toLowerCase())) {
        return jsonErr(c, 403, "FORBIDDEN", "Invalid report view code.");
      }
      let contentCalendar: unknown;
      try {
        contentCalendar = JSON.parse(row.content_calendar_json);
      } catch {
        contentCalendar = [];
      }
      return c.json({
        ok: true,
        report_preview: {
          client_id: row.id,
          org_id: row.org_id,
          hub_room_id: row.hub_room_id ?? null,
          workspace_room_id: row.workspace_room_id,
          client_name: row.client_name,
          client_slug: row.client_slug,
          status: row.status,
          content_calendar: contentCalendar,
          has_report_share: true,
          report_share_ref: redactShareTokenRef(row.report_share_token),
          updated_at: row.updated_at,
        },
      });
    }

    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const orgMembership =
      actor.actorType === "human"
        ? await c.env.DB.prepare(
            `SELECT o.created_by_user_id AS owner,
                    (SELECT h.role FROM organization_human_memberships h
                     WHERE h.org_id = o.id AND h.user_id = ? AND h.status = 'active' LIMIT 1) AS org_role
             FROM organizations o WHERE o.id = ? LIMIT 1`,
          )
            .bind(actor.actorId, actor.orgId)
            .first<{ owner: string; org_role: string | null }>()
        : null;
    const isOrgAdmin =
      actor.actorType === "human" &&
      Boolean(
        orgMembership &&
        (orgMembership.owner === actor.actorId ||
          orgMembership.org_role === "owner" ||
          orgMembership.org_role === "admin"),
      );

    const row = await (
      isOrgAdmin
        ? c.env.DB.prepare(
            `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                    c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
             FROM w4_agency_clients c
             WHERE c.id = ? AND c.org_id = ? AND (c.hub_room_id = ? OR c.workspace_room_id = ?)
             LIMIT 1`,
          ).bind(clientId, actor.orgId, actor.roomId, actor.roomId)
        : actor.actorType === "human"
          ? c.env.DB.prepare(
              `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                      c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
               FROM w4_agency_clients c
               WHERE c.id = ?
                 AND c.org_id = ?
                 AND (
                   c.workspace_room_id = ?
                   OR (
                     c.hub_room_id = ?
                     AND EXISTS (
                       SELECT 1 FROM room_roles rr
                       WHERE rr.org_id = c.org_id
                         AND rr.room_id = c.workspace_room_id
                         AND rr.actor_type = 'human'
                         AND rr.actor_id = ?
                     )
                   )
                 )
               LIMIT 1`,
            ).bind(clientId, actor.orgId, actor.roomId, actor.roomId, actor.actorId)
          : c.env.DB.prepare(
              `SELECT c.id, c.org_id, c.hub_room_id, c.client_name, c.client_slug, c.workspace_room_id,
                      c.content_calendar_json, c.report_share_token, c.status, c.created_at, c.updated_at
               FROM w4_agency_clients c
               WHERE c.id = ? AND c.org_id = ? AND c.workspace_room_id = ?
               LIMIT 1`,
            ).bind(clientId, actor.orgId, actor.roomId)
    ).first<AgencyClientRow & { hub_room_id?: string | null }>();

    if (!row) {
      return jsonErr(c, 404, "NOT_FOUND", "Agency client report was not found.");
    }

    let contentCalendar: unknown;
    try {
      contentCalendar = JSON.parse(row.content_calendar_json);
    } catch {
      contentCalendar = [];
    }

    return c.json({
      ok: true,
      report_preview: {
        client_id: row.id,
        org_id: row.org_id,
        hub_room_id: row.hub_room_id ?? null,
        workspace_room_id: row.workspace_room_id,
        client_name: row.client_name,
        client_slug: row.client_slug,
        status: row.status,
        content_calendar: contentCalendar,
        has_report_share: Boolean(row.report_share_token),
        report_share_ref: redactShareTokenRef(row.report_share_token),
        updated_at: row.updated_at,
      },
    });
  });

  // =========================================================================
  // 6. EDUCATION PACK
  // =========================================================================
  app.post(`${base}/education/rubrics`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createRubricSchema);
    if (!body.ok) return body.response;

    const id = makePackOpId("erub");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_education_rubrics (
         id, org_id, room_id, title, max_score, criteria_json, created_by, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        body.data.title,
        body.data.max_score,
        JSON.stringify(body.data.criteria),
        actor.actorId,
        now,
      )
      .first<RubricRow>();

    return c.json(
      {
        ok: true,
        rubric: row ? { ...row, criteria: body.data.criteria } : null,
      },
      201,
    );
  });

  app.get(`${base}/education/rubrics`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_education_rubrics
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<RubricRow>();

    const rubrics = (results ?? []).map((row) => {
      let criteria: unknown;
      try {
        criteria = JSON.parse(row.criteria_json);
      } catch {
        criteria = [];
      }
      return { ...row, criteria };
    });

    return c.json({ ok: true, rubrics });
  });

  app.post(`${base}/education/submissions`, async (c) => {
    const actor = await w2RoomAccess(c, "room.message.send");
    if (actor instanceof Response) return actor;

    const body = await parseBody(c, createSubmissionSchema);
    if (!body.ok) return body.response;

    const rubric = await c.env.DB.prepare(
      `SELECT id, max_score FROM w4_education_rubrics
       WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(body.data.rubric_id, actor.orgId, actor.roomId)
      .first<{ id: string; max_score: number }>();

    if (!rubric) {
      return jsonErr(c, 404, "RUBRIC_NOT_FOUND", "Rubric was not found in this room.");
    }

    if (
      body.data.draft_score !== null &&
      body.data.draft_score !== undefined &&
      body.data.draft_score > rubric.max_score
    ) {
      return jsonErr(
        c,
        400,
        "SCORE_EXCEEDS_MAX",
        `draft_score (${body.data.draft_score}) cannot exceed rubric max_score (${rubric.max_score}).`,
      );
    }

    const id = makePackOpId("esub");
    const now = new Date().toISOString();
    const row = await c.env.DB.prepare(
      `INSERT INTO w4_education_submissions (
         id, org_id, room_id, rubric_id, learner_ref, submission_text, draft_score,
         draft_feedback, review_status, reviewed_by, reviewed_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft_graded', NULL, NULL, ?)
       RETURNING *`,
    )
      .bind(
        id,
        actor.orgId,
        actor.roomId,
        rubric.id,
        body.data.learner_ref,
        body.data.submission_text,
        body.data.draft_score ?? null,
        body.data.draft_feedback,
        now,
      )
      .first<SubmissionRow>();

    return c.json({ ok: true, submission: row }, 201);
  });

  app.get(`${base}/education/submissions`, async (c) => {
    const actor = await w2RoomAccess(c, "room.read");
    if (actor instanceof Response) return actor;

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM w4_education_submissions
       WHERE org_id = ? AND room_id = ?
       ORDER BY created_at DESC
       LIMIT 100`,
    )
      .bind(actor.orgId, actor.roomId)
      .all<SubmissionRow>();

    return c.json({ ok: true, submissions: results ?? [] });
  });

  app.post(`${base}/education/submissions/:id/review`, async (c) => {
    const actor = await w2RoomAccess(c, "workflow.approve");
    if (actor instanceof Response) return actor;

    if (!isHumanApprover(actor)) {
      return jsonErr(
        c,
        403,
        "FORBIDDEN",
        "Human owner or approver role is required to review graded submissions.",
      );
    }

    const id = c.req.param("id");
    if (!ROW_ID_RE.test(id)) {
      return jsonErr(c, 404, "NOT_FOUND", "Submission was not found.");
    }

    const body = await parseBody(c, reviewSubmissionSchema);
    if (!body.ok) return body.response;

    const nextStatus = (body.data.decision ?? body.data.review_status)!;
    const existing = await c.env.DB.prepare(
      `SELECT * FROM w4_education_submissions WHERE id = ? AND org_id = ? AND room_id = ? LIMIT 1`,
    )
      .bind(id, actor.orgId, actor.roomId)
      .first<SubmissionRow>();
    if (!existing) {
      return jsonErr(c, 404, "NOT_FOUND", "Submission was not found.");
    }
    if (existing.review_status !== "draft_graded" && existing.review_status !== "pending_review") {
      return jsonErr(
        c,
        409,
        "INVALID_STATE",
        `Cannot review submission in '${existing.review_status}' status.`,
      );
    }

    const now = new Date().toISOString();
    const updated = await c.env.DB.prepare(
      `UPDATE w4_education_submissions
       SET review_status = ?,
           draft_feedback = COALESCE(?, draft_feedback),
           reviewed_by = ?,
           reviewed_at = ?
       WHERE id = ? AND org_id = ? AND room_id = ? AND review_status IN ('draft_graded', 'pending_review')
       RETURNING *`,
    )
      .bind(
        nextStatus,
        body.data.draft_feedback ?? null,
        actor.actorId,
        now,
        id,
        actor.orgId,
        actor.roomId,
      )
      .first<SubmissionRow>();

    if (!updated) {
      return jsonErr(c, 409, "INVALID_STATE", "Submission state changed concurrently.");
    }

    await recordSensitiveAuditIfEnabled(c.env, {
      orgId: actor.orgId,
      actorType: "human",
      actorId: actor.actorId,
      category: "task.approval",
      action: `w4.education.submission_${nextStatus}`,
      targetType: "w4_education_submission",
      targetId: id,
      metadata: { room_id: actor.roomId, rubric_id: updated.rubric_id },
    });

    return c.json({ ok: true, submission: updated });
  });
}
