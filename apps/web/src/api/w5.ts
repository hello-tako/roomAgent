import { ApiError, makeIdempotencyKey, requestJson } from "./kumiro";
import { apiHref } from "./origin";

export type ChatChannel = "slack" | "discord" | "telegram" | "line" | "teams" | "email";
export type ChatWakePolicy = "none" | "allowlist" | "room_managers" | "all_mentions";

export const CHAT_CHANNELS: readonly ChatChannel[] = [
  "slack",
  "discord",
  "telegram",
  "line",
  "teams",
  "email",
];

export const CHAT_WAKE_POLICIES: readonly ChatWakePolicy[] = [
  "none",
  "allowlist",
  "room_managers",
  "all_mentions",
];

export interface ChatConnectorRecord {
  id: string;
  org_id: string;
  room_id: string;
  employee_id: string;
  channel: ChatChannel;
  external_target_id: string;
  secret_hint: string;
  wake_policy: ChatWakePolicy;
  sender_allowlist?: string[];
  sender_allowlist_json?: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export type ToolProvider =
  | "github"
  | "gitlab"
  | "linear"
  | "jira"
  | "notion"
  | "gdrive"
  | "figma"
  | "webhook"
  | "zapier"
  | "make";

export type ToolConnectorMode = "read_only" | "read_write" | "webhook_only";

export const TOOL_PROVIDERS: readonly ToolProvider[] = [
  "github",
  "gitlab",
  "linear",
  "jira",
  "notion",
  "gdrive",
  "figma",
  "webhook",
  "zapier",
  "make",
];

export const TOOL_MODES: readonly ToolConnectorMode[] = ["read_only", "read_write", "webhook_only"];

export interface ToolConnectorRecord {
  id: string;
  org_id: string;
  room_id: string;
  provider: ToolProvider;
  mode: ToolConnectorMode;
  target_ref: string;
  secret_hint: string;
  config?: Record<string, unknown>;
  config_json?: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ToolSyncDeliveryRecord {
  id: string;
  org_id: string;
  connector_id: string;
  direction: "inbound" | "outbound";
  event_type: string;
  external_delivery_id: string;
  status: "synced" | "delivered" | "rejected" | "failed";
  http_status?: number | null;
  created_at: string;
}

export interface PublicWebhookRecord {
  id: string;
  org_id: string;
  name: string;
  target_url: string;
  secret_hint: string;
  events?: string[];
  events_json?: string;
  status: "active" | "paused";
  created_by: string;
  created_at: string;
  updated_at: string;
}

export type MarketplaceListingKind = "agent" | "pack";
export type ModerationStatus = "pending" | "approved" | "rejected";

export interface MarketplaceListingRecord {
  id: string;
  publisher_org_id: string;
  publisher_user_id: string;
  slug: string;
  kind: MarketplaceListingKind;
  name: string;
  summary: string;
  version: string;
  manifest?: Record<string, unknown>;
  manifest_json?: string;
  moderation_status: ModerationStatus;
  moderation_note?: string | null;
  moderated_by?: string | null;
  price_cents: number;
  install_count: number;
  rating_avg: number;
  rating_count: number;
  created_at: string;
  updated_at: string;
}

export interface MarketplaceReviewRecord {
  id: string;
  listing_id: string;
  reviewer_org_id: string;
  reviewer_user_id: string;
  rating: number;
  comment: string;
  created_at: string;
  updated_at: string;
}

export interface MarketplaceInstallRecord {
  id: string;
  listing_id: string;
  org_id: string;
  room_id?: string | null;
  installed_by: string;
  charged_cents: number;
  status: "active" | "uninstalled";
  installed_at: string;
}

export function isW5FeatureDisabledError(err: unknown): boolean {
  return err instanceof ApiError && err.code === "FEATURE_DISABLED";
}

function roomIntegrationsBase(orgId: string, roomId: string): string {
  return `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}`;
}

// ---------------------------------------------------------------------------
// 1. Two-Way Chat Connectors
// ---------------------------------------------------------------------------

export async function listChatConnectors(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; connectors: ChatConnectorRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    connectors?: ChatConnectorRecord[];
    items?: ChatConnectorRecord[];
  }>(`${roomIntegrationsBase(orgId, roomId)}/chat-connectors`);
  return { ok: true, connectors: res.connectors ?? res.items ?? [] };
}

export async function createChatConnector(
  orgId: string,
  roomId: string,
  input: {
    employee_id: string;
    channel: ChatChannel;
    external_target_id: string;
    signing_secret: string;
    wake_policy: ChatWakePolicy;
    sender_allowlist?: string[];
  },
): Promise<{ ok: true; connector: ChatConnectorRecord }> {
  return requestJson<{ ok: true; connector: ChatConnectorRecord }>(
    `${roomIntegrationsBase(orgId, roomId)}/chat-connectors`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w5chat"),
    },
  );
}

export async function deleteChatConnector(
  orgId: string,
  roomId: string,
  connectorId: string,
): Promise<{ ok: true }> {
  return requestJson<{ ok: true }>(
    `${roomIntegrationsBase(orgId, roomId)}/chat-connectors/${encodeURIComponent(connectorId)}`,
    {
      method: "DELETE",
      idempotencyKey: makeIdempotencyKey("w5chatdel"),
    },
  );
}

// ---------------------------------------------------------------------------
// 2. Tool & Automation Connectors
// ---------------------------------------------------------------------------

export async function listToolConnectors(
  orgId: string,
  roomId: string,
): Promise<{ ok: true; connectors: ToolConnectorRecord[] }> {
  const res = await requestJson<{
    ok?: boolean;
    connectors?: ToolConnectorRecord[];
    items?: ToolConnectorRecord[];
  }>(`${roomIntegrationsBase(orgId, roomId)}/tool-connectors`);
  return { ok: true, connectors: res.connectors ?? res.items ?? [] };
}

export async function createToolConnector(
  orgId: string,
  roomId: string,
  input: {
    provider: ToolProvider;
    mode: ToolConnectorMode;
    target_ref: string;
    signing_secret?: string;
    config?: Record<string, unknown>;
  },
): Promise<{ ok: true; connector: ToolConnectorRecord }> {
  const normalizedMode: ToolConnectorMode = input.provider === "figma" ? "read_only" : input.mode;
  return requestJson<{ ok: true; connector: ToolConnectorRecord }>(
    `${roomIntegrationsBase(orgId, roomId)}/tool-connectors`,
    {
      method: "POST",
      body: { ...input, mode: normalizedMode },
      idempotencyKey: makeIdempotencyKey("w5tool"),
    },
  );
}

export async function syncToolConnector(
  orgId: string,
  roomId: string,
  connectorId: string,
  input?: { event_type?: string; payload?: Record<string, unknown> },
): Promise<{
  ok: true;
  delivery?: ToolSyncDeliveryRecord;
  connector?: ToolConnectorRecord;
}> {
  return requestJson<{
    ok: true;
    delivery?: ToolSyncDeliveryRecord;
    connector?: ToolConnectorRecord;
  }>(
    `${roomIntegrationsBase(orgId, roomId)}/tool-connectors/${encodeURIComponent(connectorId)}/sync`,
    {
      method: "POST",
      body: input ?? { event_type: "manual.sync", payload: {} },
      idempotencyKey: makeIdempotencyKey("w5sync"),
    },
  );
}

// ---------------------------------------------------------------------------
// 3. Public API v1 & Webhooks
// ---------------------------------------------------------------------------

export function publicOpenApiUrl(): string {
  return apiHref("/v1/openapi.json");
}

export async function listPublicWebhooks(orgId?: string): Promise<{
  ok: true;
  webhooks: PublicWebhookRecord[];
}> {
  const qs = orgId ? `?org_id=${encodeURIComponent(orgId)}` : "";
  const res = await requestJson<{
    ok?: boolean;
    webhooks?: PublicWebhookRecord[];
    items?: PublicWebhookRecord[];
  }>(`/v1/webhooks${qs}`);
  return { ok: true, webhooks: res.webhooks ?? res.items ?? [] };
}

export async function createPublicWebhook(input: {
  org_id?: string;
  name: string;
  target_url: string;
  signing_secret?: string;
  events?: string[];
}): Promise<{ ok?: boolean; webhook: PublicWebhookRecord; signing_secret?: string }> {
  return requestJson<{ ok?: boolean; webhook: PublicWebhookRecord; signing_secret?: string }>(
    "/v1/webhooks",
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w5wh"),
    },
  );
}

// ---------------------------------------------------------------------------
// 4. Community Marketplace
// ---------------------------------------------------------------------------

export async function listMarketplaceListings(
  orgId: string,
  filters?: { kind?: MarketplaceListingKind | "all"; status?: ModerationStatus | "all" },
): Promise<{ ok: true; listings: MarketplaceListingRecord[] }> {
  const params = new URLSearchParams();
  if (filters?.kind && filters.kind !== "all") params.set("kind", filters.kind);
  if (filters?.status && filters.status !== "all") params.set("status", filters.status);
  const qs = params.toString();
  const res = await requestJson<{
    ok?: boolean;
    listings?: MarketplaceListingRecord[];
    items?: MarketplaceListingRecord[];
  }>(`/orgs/${encodeURIComponent(orgId)}/marketplace/listings${qs ? `?${qs}` : ""}`);
  return { ok: true, listings: res.listings ?? res.items ?? [] };
}

export async function createMarketplaceListing(
  orgId: string,
  input: {
    slug: string;
    kind: MarketplaceListingKind;
    name: string;
    summary: string;
    version: string;
    manifest: Record<string, unknown>;
  },
): Promise<{ ok: true; listing: MarketplaceListingRecord }> {
  return requestJson<{ ok: true; listing: MarketplaceListingRecord }>(
    `/orgs/${encodeURIComponent(orgId)}/marketplace/listings`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w5mkt"),
    },
  );
}

export async function moderateMarketplaceListing(
  orgId: string,
  listingId: string,
  input: { decision: "approved" | "rejected"; note?: string },
): Promise<{ ok: true; listing: MarketplaceListingRecord }> {
  return requestJson<{ ok: true; listing: MarketplaceListingRecord }>(
    `/orgs/${encodeURIComponent(orgId)}/marketplace/listings/${encodeURIComponent(listingId)}/moderate`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w5mod"),
    },
  );
}

export async function createMarketplaceReview(
  orgId: string,
  listingId: string,
  input: { rating: number; comment: string },
): Promise<{
  ok: true;
  review: MarketplaceReviewRecord;
  listing?: MarketplaceListingRecord;
}> {
  return requestJson<{
    ok: true;
    review: MarketplaceReviewRecord;
    listing?: MarketplaceListingRecord;
  }>(
    `/orgs/${encodeURIComponent(orgId)}/marketplace/listings/${encodeURIComponent(listingId)}/reviews`,
    {
      method: "POST",
      body: input,
      idempotencyKey: makeIdempotencyKey("w5rev"),
    },
  );
}

export async function installMarketplaceListing(
  orgId: string,
  listingId: string,
  input?: { room_id?: string },
): Promise<{
  ok: true;
  install: MarketplaceInstallRecord;
  listing?: MarketplaceListingRecord;
}> {
  return requestJson<{
    ok: true;
    install: MarketplaceInstallRecord;
    listing?: MarketplaceListingRecord;
  }>(
    `/orgs/${encodeURIComponent(orgId)}/marketplace/listings/${encodeURIComponent(listingId)}/install`,
    {
      method: "POST",
      body: input ?? {},
      idempotencyKey: makeIdempotencyKey("w5inst"),
    },
  );
}
