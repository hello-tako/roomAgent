import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";
import { apiHref } from "./origin";
import { getHuman } from "./session";

export type PackCategory =
  "dev" | "creator" | "commerce" | "research" | "support" | "agency" | "education" | "localization";

export interface PackRoleSpec {
  role_id?: string;
  label?: string;
  instructions?: string;
  recommended_clients?: string[];
  id?: string;
  role?: string;
  name?: string;
  title?: string;
  description?: string;
}

export interface PackApprovalGate {
  step_id?: string;
  action_kind?: string;
  requires_human_approval?: boolean;
  id?: string;
  action?: string;
  title?: string;
  label?: string;
  required_role?: string;
  mandatory?: boolean;
}

export interface PackWorkflowStep {
  id: string;
  title: string;
  owner_role?: string;
  output_kind?: string;
  sample_output?: string;
  role?: string;
  description?: string;
  requires_approval?: boolean;
  approval_gate?: string | null;
}

export interface IndustryPackSummary {
  id: string;
  version: string;
  name?: string;
  title?: string;
  category?: PackCategory | string;
  description?: string;
  summary?: string;
  enabled: boolean;
  source: "builtin" | "custom_file";
  suggested_roles: Array<string | PackRoleSpec>;
  tools: string[];
  approval_gates: Array<string | PackApprovalGate>;
  workflow_steps?: PackWorkflowStep[];
}

export interface IndustryPackManifest {
  id: string;
  version: string;
  name?: string;
  title?: string;
  category?: PackCategory | string;
  description?: string;
  summary?: string;
  room_template?: {
    name_prefix?: string;
    default_topic?: string;
  } & Record<string, unknown>;
  suggested_roles: Array<string | PackRoleSpec>;
  tools: string[];
  approval_gates: Array<string | PackApprovalGate>;
  workflow_steps: PackWorkflowStep[];
  docs_md?: string;
  starter_prompts?: string[];
}

export type IndustryPackDetail = IndustryPackManifest & {
  enabled: boolean;
  source: "builtin" | "custom_file";
};

export interface PackInstallationRecord {
  id: string;
  org_id: string;
  room_id: string;
  pack_id: string;
  pack_version: string;
  pack_source: "builtin" | "custom_file";
  manifest?: IndustryPackManifest;
  manifest_json?: string;
  installed_by: string;
  status: "active" | "archived";
  installed_at: string;
  updated_at: string;
}

export interface PackStepRunRecord {
  id: string;
  org_id: string;
  room_id: string;
  installation_id: string;
  step_id: string;
  agent_id: string;
  status: "pending_approval" | "completed" | "blocked" | "failed";
  input_json?: string;
  output_json?: string;
  output?: Record<string, unknown>;
  created_at: string;
  completed_at: string | null;
}

export interface InstallPackResponse {
  ok: true;
  installation: PackInstallationRecord;
  room: {
    id: string;
    name: string;
    status?: string;
    created_at?: string;
  };
}

export type CreatorStoryboardTargetStatus = "fact_checked" | "approved" | "exported";

export type CreatorAssetType = "image" | "font" | "audio" | "video";

export interface CreatorStoryboardRecord {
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
  approved_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatorAssetRecord {
  id: string;
  org_id: string;
  room_id: string;
  asset_type: CreatorAssetType;
  title: string;
  license_name: string;
  license_url?: string | null;
  asset_uri: string;
  created_by: string;
  created_at: string;
}

export interface CommerceProductRecord {
  id: string;
  org_id: string;
  room_id: string;
  sku: string;
  title: string;
  locale: "en" | "vi" | "ja";
  description: string;
  price_cents: number;
  currency: string;
  image_url?: string | null;
  publish_channel: "shopify" | "tiktok_shop" | "custom";
  publish_status: "draft" | "pending_approval" | "approved" | "published" | "rejected";
  approved_by?: string | null;
  approved_at?: string | null;
  published_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ResearchSourceRecord {
  id: string;
  org_id: string;
  room_id: string;
  claim_id: string;
  title: string;
  source_url: string;
  excerpt: string;
  verification_status: "unverified" | "verified" | "disputed";
  verified_by?: string | null;
  verified_at?: string | null;
  created_at: string;
}

export interface ResearchReportRecord {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  toc?: Array<{ level: number; text?: string; title?: string; slug?: string; anchor?: string }>;
  toc_json?: string;
  body_md: string;
  citation_count: number;
  status: "draft" | "verified" | "approved";
  created_at: string;
  updated_at: string;
}

export interface SupportTicketRecord {
  id: string;
  org_id: string;
  room_id: string;
  channel: "slack" | "discord" | "telegram" | "line" | "email" | "web";
  requester_ref: string;
  subject: string;
  draft_reply: string;
  final_reply?: string | null;
  approval_status: "pending" | "approved" | "rejected" | "sent";
  approved_by?: string | null;
  sla_due_at: string;
  sla_breached: number | boolean;
  assigned_employee_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgencyClientRecord {
  id: string;
  org_id: string;
  hub_room_id?: string | null;
  client_name: string;
  client_slug: string;
  workspace_room_id: string;
  content_calendar?: Array<Record<string, unknown>>;
  content_calendar_json?: string;
  report_share_ref?: string | null;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
}

export interface EducationRubricRecord {
  id: string;
  org_id: string;
  room_id: string;
  title: string;
  max_score: number;
  criteria?: Array<{ name: string; points: number; description?: string }>;
  criteria_json?: string;
  created_by: string;
  created_at: string;
}

export interface EducationSubmissionRecord {
  id: string;
  org_id: string;
  room_id: string;
  rubric_id: string;
  learner_ref: string;
  submission_text: string;
  draft_score: number | null;
  draft_feedback: string;
  review_status: "draft_graded" | "pending_review" | "approved" | "returned";
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  created_at: string;
}

export function isW4FeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.code === "FEATURE_DISABLED";
}

export const isFeatureDisabledError = isW4FeatureDisabledError;

async function fetchPackExportText(path: string, jsonKey: string): Promise<string> {
  const human = getHuman();
  if (!human) {
    throw new ApiError(401, "SESSION_INVALID", "Not signed in.");
  }
  const headers: Record<string, string> = {};
  if (human.token) {
    headers.authorization = `Bearer ${human.token}`;
  }
  const res = await fetch(apiHref(path), {
    credentials: "include",
    method: "GET",
    headers,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new ApiError(res.status, "EXPORT_FAILED", `Export failed (${res.status})`);
  }
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const val = parsed[jsonKey];
      if (typeof val === "string") return val;
    } catch {
      // fall back to raw text
    }
  }
  return text;
}

function packOpsBase(orgId: string, roomId: string): string {
  return `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/pack-ops`;
}

// ---------------------------------------------------------------------------
// 1. Packs Catalog, Custom Import, Installation & Step Runs
// ---------------------------------------------------------------------------

export async function listPacks(
  orgId: string,
): Promise<{ ok: true; packs: IndustryPackSummary[] }> {
  return requestJson<{ ok: true; packs: IndustryPackSummary[] }>(
    `/orgs/${encodeURIComponent(orgId)}/packs`,
  );
}

export async function getPack(
  orgId: string,
  packId: string,
): Promise<{ ok: true; pack: IndustryPackDetail }> {
  return requestJson<{ ok: true; pack: IndustryPackDetail }>(
    `/orgs/${encodeURIComponent(orgId)}/packs/${encodeURIComponent(packId)}`,
  );
}

export async function importCustomPack(
  orgId: string,
  manifest: Record<string, unknown>,
): Promise<{ ok: true; pack: IndustryPackSummary }> {
  return requestJson<{ ok: true; pack: IndustryPackSummary }>(
    `/orgs/${encodeURIComponent(orgId)}/packs/custom`,
    {
      method: "POST",
      body: { manifest },
      idempotencyKey: makeIdempotencyKey("w4custom"),
    },
  );
}

export async function installPackIntoRoom(
  orgId: string,
  packId: string,
  input: { room_id?: string; room_name?: string } = {},
): Promise<InstallPackResponse> {
  return requestJson<InstallPackResponse>(
    `/orgs/${encodeURIComponent(orgId)}/packs/${encodeURIComponent(packId)}/install`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4install"),
    },
  );
}

export async function listRoomPacks(
  orgId: string,
  roomId: string,
): Promise<{
  ok: true;
  installations: PackInstallationRecord[];
  step_runs: PackStepRunRecord[];
}> {
  return requestJson<{
    ok: true;
    installations: PackInstallationRecord[];
    step_runs: PackStepRunRecord[];
  }>(`/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/packs`);
}

export async function runPackStep(
  orgId: string,
  roomId: string,
  installationId: string,
  stepId: string,
  input: Record<string, unknown> = {},
): Promise<{ ok: true; step_run: PackStepRunRecord }> {
  return requestJson<{ ok: true; step_run: PackStepRunRecord }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/packs/${encodeURIComponent(installationId)}/steps/${encodeURIComponent(stepId)}/run`,
    {
      method: "POST",
      body: { input },
      idempotencyKey: makeIdempotencyKey("w4step"),
    },
  );
}

export async function approvePackStep(
  orgId: string,
  roomId: string,
  runId: string,
  note?: string,
): Promise<{ ok: true; step_run: PackStepRunRecord }> {
  return requestJson<{ ok: true; step_run: PackStepRunRecord }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/packs/steps/${encodeURIComponent(runId)}/approve`,
    {
      method: "POST",
      body: note ? { note } : {},
      idempotencyKey: makeIdempotencyKey("w4appr"),
    },
  );
}

// ---------------------------------------------------------------------------
// 2. Creator Storyboards & SRT Export
// ---------------------------------------------------------------------------

export async function listCreatorStoryboards(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; storyboards: CreatorStoryboardRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    storyboards?: CreatorStoryboardRecord[];
    items?: CreatorStoryboardRecord[];
  }>(`${packOpsBase(orgId, roomId)}/creator/storyboards`);
  return { ok: true, storyboards: res.storyboards ?? res.items ?? [] };
}

export async function createCreatorStoryboard(
  orgId: string,
  roomId: string,
  input: {
    title: string;
    scene_no: number;
    speaker: string;
    dialogue: string;
    visual_note?: string;
    duration_sec?: number;
  },
): Promise<{ ok: true; storyboard: CreatorStoryboardRecord }> {
  return requestJson<{ ok: true; storyboard: CreatorStoryboardRecord }>(
    `${packOpsBase(orgId, roomId)}/creator/storyboards`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4scene"),
    },
  );
}

export async function transitionCreatorStoryboard(
  orgId: string,
  roomId: string,
  storyboardId: string,
  to_status: CreatorStoryboardTargetStatus,
): Promise<{ ok: true; storyboard: CreatorStoryboardRecord }> {
  return requestJson<{ ok: true; storyboard: CreatorStoryboardRecord }>(
    `${packOpsBase(orgId, roomId)}/creator/storyboards/${encodeURIComponent(storyboardId)}/transition`,
    {
      method: "POST",
      body: { to_status },
      idempotencyKey: makeIdempotencyKey("w4sbtr"),
    },
  );
}

export async function listCreatorAssets(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; assets: CreatorAssetRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    assets?: CreatorAssetRecord[];
    items?: CreatorAssetRecord[];
  }>(`${packOpsBase(orgId, roomId)}/creator/assets`);
  return { ok: true, assets: res.assets ?? res.items ?? [] };
}

export async function createCreatorAsset(
  orgId: string,
  roomId: string,
  input: {
    asset_type: CreatorAssetType;
    title: string;
    license_name: string;
    license_url?: string;
    asset_uri: string;
  },
): Promise<{ ok: true; asset: CreatorAssetRecord }> {
  const trimmedUrl = input.license_url?.trim();
  return requestJson<{ ok: true; asset: CreatorAssetRecord }>(
    `${packOpsBase(orgId, roomId)}/creator/assets`,
    {
      method: "POST",
      body: {
        asset_type: input.asset_type,
        title: input.title,
        license_name: input.license_name,
        ...(trimmedUrl ? { license_url: trimmedUrl } : {}),
        asset_uri: input.asset_uri,
      },
      idempotencyKey: makeIdempotencyKey("w4asset"),
    },
  );
}

export async function exportCreatorStoryboardSrt(orgId: string, roomId: string): Promise<string> {
  return fetchPackExportText(`${packOpsBase(orgId, roomId)}/creator/storyboards/export.srt`, "srt");
}

// ---------------------------------------------------------------------------
// 3. Commerce Products, CSV Import/Export, Approval Gate & Publish
// ---------------------------------------------------------------------------

export async function listCommerceProducts(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; products: CommerceProductRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    products?: CommerceProductRecord[];
    items?: CommerceProductRecord[];
  }>(`${packOpsBase(orgId, roomId)}/commerce/products`);
  return { ok: true, products: res.products ?? res.items ?? [] };
}

export async function createCommerceProduct(
  orgId: string,
  roomId: string,
  input: {
    sku: string;
    title: string;
    locale?: "en" | "vi" | "ja";
    description?: string;
    price_cents: number;
    currency?: string;
    publish_channel?: "shopify" | "tiktok_shop" | "custom";
  },
): Promise<{ ok: true; product: CommerceProductRecord }> {
  return requestJson<{ ok: true; product: CommerceProductRecord }>(
    `${packOpsBase(orgId, roomId)}/commerce/products`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4prod"),
    },
  );
}

export async function importCommerceProductsCsv(
  orgId: string,
  roomId: string,
  csv: string,
): Promise<{ ok: true; imported: number; products?: CommerceProductRecord[] }> {
  const res = await requestJson<{
    ok: true;
    imported_count?: number;
    imported?: number;
    products?: CommerceProductRecord[];
  }>(`${packOpsBase(orgId, roomId)}/commerce/products/import-csv`, {
    method: "POST",
    body: { csv },
    idempotencyKey: makeIdempotencyKey("w4csvin"),
  });
  return {
    ok: true,
    imported: res.imported_count ?? res.imported ?? 0,
    products: res.products,
  };
}

export async function requestCommerceApproval(
  orgId: string,
  roomId: string,
  productId: string,
): Promise<{ ok: true; product: CommerceProductRecord }> {
  return requestJson<{ ok: true; product: CommerceProductRecord }>(
    `${packOpsBase(orgId, roomId)}/commerce/products/${encodeURIComponent(productId)}/request-approval`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w4reqapp"),
    },
  );
}

export async function approveCommerceProduct(
  orgId: string,
  roomId: string,
  productId: string,
): Promise<{ ok: true; product: CommerceProductRecord }> {
  return requestJson<{ ok: true; product: CommerceProductRecord }>(
    `${packOpsBase(orgId, roomId)}/commerce/products/${encodeURIComponent(productId)}/approve`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w4prodapp"),
    },
  );
}

export async function publishCommerceProduct(
  orgId: string,
  roomId: string,
  productId: string,
): Promise<{ ok: true; product: CommerceProductRecord }> {
  return requestJson<{ ok: true; product: CommerceProductRecord }>(
    `${packOpsBase(orgId, roomId)}/commerce/products/${encodeURIComponent(productId)}/publish`,
    {
      method: "POST",
      body: {},
      idempotencyKey: makeIdempotencyKey("w4pub"),
    },
  );
}

export async function exportCommerceProductsCsv(orgId: string, roomId: string): Promise<string> {
  return fetchPackExportText(`${packOpsBase(orgId, roomId)}/commerce/products/export.csv`, "csv");
}

// ---------------------------------------------------------------------------
// 4. Research Citations & TOC Reports
// ---------------------------------------------------------------------------

export async function listResearchSources(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; sources: ResearchSourceRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    sources?: ResearchSourceRecord[];
    items?: ResearchSourceRecord[];
  }>(`${packOpsBase(orgId, roomId)}/research/sources`);
  return { ok: true, sources: res.sources ?? res.items ?? [] };
}

export async function createResearchSource(
  orgId: string,
  roomId: string,
  input: {
    claim_id: string;
    title: string;
    source_url: string;
    excerpt?: string;
  },
): Promise<{ ok: true; source: ResearchSourceRecord }> {
  return requestJson<{ ok: true; source: ResearchSourceRecord }>(
    `${packOpsBase(orgId, roomId)}/research/sources`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4src"),
    },
  );
}

export async function verifyResearchSource(
  orgId: string,
  roomId: string,
  sourceId: string,
  verification_status: "verified" | "disputed",
): Promise<{ ok: true; source: ResearchSourceRecord }> {
  return requestJson<{ ok: true; source: ResearchSourceRecord }>(
    `${packOpsBase(orgId, roomId)}/research/sources/${encodeURIComponent(sourceId)}/verify`,
    {
      method: "POST",
      body: { verification_status },
      idempotencyKey: makeIdempotencyKey("w4verify"),
    },
  );
}

export async function listResearchReports(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; reports: ResearchReportRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    reports?: ResearchReportRecord[];
    items?: ResearchReportRecord[];
  }>(`${packOpsBase(orgId, roomId)}/research/reports`);
  return { ok: true, reports: res.reports ?? res.items ?? [] };
}

export async function createResearchReport(
  orgId: string,
  roomId: string,
  input: { title: string; body_md: string; source_ids: string[] },
): Promise<{ ok: true; report: ResearchReportRecord }> {
  return requestJson<{ ok: true; report: ResearchReportRecord }>(
    `${packOpsBase(orgId, roomId)}/research/reports`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4rpt"),
    },
  );
}

// ---------------------------------------------------------------------------
// 5. Support Omnichannel SLA Inbox
// ---------------------------------------------------------------------------

export async function listSupportTickets(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; tickets: SupportTicketRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    tickets?: SupportTicketRecord[];
    items?: SupportTicketRecord[];
  }>(`${packOpsBase(orgId, roomId)}/support/tickets`);
  return { ok: true, tickets: res.tickets ?? res.items ?? [] };
}

export async function createSupportTicket(
  orgId: string,
  roomId: string,
  input: {
    channel: SupportTicketRecord["channel"];
    requester_ref: string;
    subject: string;
    sla_due_at?: string;
  },
): Promise<{ ok: true; ticket: SupportTicketRecord }> {
  return requestJson<{ ok: true; ticket: SupportTicketRecord }>(
    `${packOpsBase(orgId, roomId)}/support/tickets`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4tkt"),
    },
  );
}

export async function draftSupportTicketReply(
  orgId: string,
  roomId: string,
  ticketId: string,
  draft_reply: string,
): Promise<{ ok: true; ticket: SupportTicketRecord }> {
  return requestJson<{ ok: true; ticket: SupportTicketRecord }>(
    `${packOpsBase(orgId, roomId)}/support/tickets/${encodeURIComponent(ticketId)}/draft`,
    {
      method: "POST",
      body: { draft_reply },
      idempotencyKey: makeIdempotencyKey("w4draft"),
    },
  );
}

export const saveSupportTicketDraft = draftSupportTicketReply;

export async function approveSupportTicketReply(
  orgId: string,
  roomId: string,
  ticketId: string,
  final_reply?: string,
): Promise<{ ok: true; ticket: SupportTicketRecord }> {
  return requestJson<{ ok: true; ticket: SupportTicketRecord }>(
    `${packOpsBase(orgId, roomId)}/support/tickets/${encodeURIComponent(ticketId)}/approve`,
    {
      method: "POST",
      body: final_reply !== undefined ? { final_reply } : {},
      idempotencyKey: makeIdempotencyKey("w4tktapp"),
    },
  );
}

// ---------------------------------------------------------------------------
// 6. Agency Multi-Client Rooms
// ---------------------------------------------------------------------------

export async function listAgencyClients(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; clients: AgencyClientRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    clients?: AgencyClientRecord[];
    items?: AgencyClientRecord[];
  }>(`${packOpsBase(orgId, roomId)}/agency/clients`);
  return { ok: true, clients: res.clients ?? res.items ?? [] };
}

export async function createAgencyClient(
  orgId: string,
  roomId: string,
  input: {
    client_name: string;
    client_slug?: string;
    content_calendar?: Array<Record<string, unknown>>;
  },
): Promise<{
  ok: true;
  client: AgencyClientRecord;
  workspace_room?: {
    id: string;
    org_id?: string;
    name: string;
    status?: string;
    created_at?: string;
  };
}> {
  const trimmedSlug = input.client_slug?.trim();
  return requestJson<{
    ok: true;
    client: AgencyClientRecord;
    workspace_room?: {
      id: string;
      org_id?: string;
      name: string;
      status?: string;
      created_at?: string;
    };
  }>(`${packOpsBase(orgId, roomId)}/agency/clients`, {
    method: "POST",
    body: {
      client_name: input.client_name,
      ...(trimmedSlug ? { client_slug: trimmedSlug } : {}),
      ...(input.content_calendar ? { content_calendar: input.content_calendar } : {}),
    },
    idempotencyKey: makeIdempotencyKey("w4client"),
  });
}

// ---------------------------------------------------------------------------
// 7. Education Rubrics & Submissions
// ---------------------------------------------------------------------------

export async function listEducationRubrics(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; rubrics: EducationRubricRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    rubrics?: EducationRubricRecord[];
    items?: EducationRubricRecord[];
  }>(`${packOpsBase(orgId, roomId)}/education/rubrics`);
  return { ok: true, rubrics: res.rubrics ?? res.items ?? [] };
}

export async function createEducationRubric(
  orgId: string,
  roomId: string,
  input: {
    title: string;
    max_score: number;
    criteria: Array<{ name: string; points: number; description?: string }>;
  },
): Promise<{ ok: true; rubric: EducationRubricRecord }> {
  return requestJson<{ ok: true; rubric: EducationRubricRecord }>(
    `${packOpsBase(orgId, roomId)}/education/rubrics`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4rubric"),
    },
  );
}

export async function listEducationSubmissions(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; submissions: EducationSubmissionRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    submissions?: EducationSubmissionRecord[];
    items?: EducationSubmissionRecord[];
  }>(`${packOpsBase(orgId, roomId)}/education/submissions`);
  return { ok: true, submissions: res.submissions ?? res.items ?? [] };
}

export async function createEducationSubmission(
  orgId: string,
  roomId: string,
  input: {
    rubric_id: string;
    learner_ref: string;
    submission_text: string;
    draft_score?: number;
    draft_feedback?: string;
  },
): Promise<{ ok: true; submission: EducationSubmissionRecord }> {
  return requestJson<{ ok: true; submission: EducationSubmissionRecord }>(
    `${packOpsBase(orgId, roomId)}/education/submissions`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4sub"),
    },
  );
}

export async function reviewEducationSubmission(
  orgId: string,
  roomId: string,
  submissionId: string,
  input: { decision: "approved" | "returned"; draft_feedback?: string },
): Promise<{ ok: true; submission: EducationSubmissionRecord }> {
  return requestJson<{ ok: true; submission: EducationSubmissionRecord }>(
    `${packOpsBase(orgId, roomId)}/education/submissions/${encodeURIComponent(submissionId)}/review`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w4revsub"),
    },
  );
}
