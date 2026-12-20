import {
  addRoomMember,
  allItems,
  ApiError,
  applyRoomControl,
  getRoom,
  issueAgentJoinCode,
  listEmployees,
  makeIdempotencyKey,
  postRoomMessage,
  prepareOnboardingAgent,
  requestJson,
  suspendEmployee,
  type EmployeeDetail,
  type EmployeeSummary,
} from "./kumiro";
import { isFeatureDisabledError } from "./errors";
import { formatConfirmResult, formatDrawerConfirmCopy } from "../console/agents/drawer-copy";
import type { Locale } from "../shared/i18n";

export type AgentKind = "personal" | "coding" | "byok" | "starter" | "bridge" | "custom";
export type ModerationMode = "auto" | "approve_before_post" | "read_only";

export interface EmployeeMetadata {
  agent_kind?: AgentKind | null;
  client_kind?: string | null;
  template_id?: string | null;
  avatar_key?: string | null;
  owner_user_id?: string | null;
  is_guest?: boolean | number | null;
  moderation_mode?: ModerationMode | null;
  verified_email?: string | null;
  description?: string | null;
  system_prompt?: string | null;
}

export type ExtendedEmployeeSummary = EmployeeSummary & EmployeeMetadata;
export type ExtendedEmployeeDetail = EmployeeDetail & EmployeeMetadata;

export interface UpdateEmployeeInput {
  display_name?: string;
  description?: string | null;
  system_prompt?: string | null;
  moderation_mode?: ModerationMode;
  agent_kind?: AgentKind;
  client_kind?: string | null;
  template_id?: string | null;
  avatar_key?: string | null;
}

const enc = encodeURIComponent;
const orgPath = (orgId: string, tail: string) => `/orgs/${enc(orgId)}/${tail}`;

export function updateEmployee(orgId: string, employeeId: string, input: UpdateEmployeeInput) {
  return requestJson<ExtendedEmployeeDetail>(orgPath(orgId, `employees/${enc(employeeId)}`), {
    method: "PATCH",
    body: input,
    idempotencyKey: makeIdempotencyKey("emp_upd"),
  });
}

export function deleteEmployee(orgId: string, employeeId: string) {
  return requestJson<{ ok: boolean; id?: string }>(orgPath(orgId, `employees/${enc(employeeId)}`), {
    method: "DELETE",
    idempotencyKey: makeIdempotencyKey("emp_del"),
  });
}

export function sendAgentTestPing(orgId: string, roomId: string, displayName: string) {
  const cleanName = displayName.trim().replace(/^@+/, "");
  return postRoomMessage(
    orgId,
    roomId,
    `@${cleanName} Hello! Please confirm you can read this room.`,
  );
}

export function removeAgentFromRoom(orgId: string, roomId: string, employeeId: string) {
  return applyRoomControl(orgId, roomId, "kick_agent", employeeId, "Removed from agent settings");
}

export async function provisionAgent(
  orgId: string,
  input: {
    existingId?: string;
    displayName: string;
    prefix?: string;
    metadata?: UpdateEmployeeInput;
    roomId?: string | null;
  },
): Promise<string> {
  let employeeId = input.existingId;
  if (!employeeId) {
    const retryKey = makeIdempotencyKey(input.prefix ?? "agt").replace(/[^a-zA-Z0-9_-]/g, "");
    const person = await prepareOnboardingAgent(orgId, input.displayName, retryKey);
    employeeId = person.id;
    if (input.metadata) {
      await updateEmployee(orgId, employeeId, input.metadata).catch(() => undefined);
    }
  }
  if (input.roomId) {
    try {
      await addRoomMember(orgId, input.roomId, employeeId);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 409)) throw err;
    }
  }
  return employeeId;
}

export async function issueRoomAgentInvite(
  orgId: string,
  input: {
    existingId?: string;
    displayName: string;
    metadata?: UpdateEmployeeInput;
    roomId?: string | null;
  },
): Promise<{ employeeId: string; code: string }> {
  const employeeId = await provisionAgent(orgId, input);
  const issued = await issueAgentJoinCode(orgId, employeeId);
  return { employeeId, code: issued.code };
}

const LIVE_PRESENCE = new Set(["online", "idle", "overloaded"]);

export async function fetchLiveRoomPresence(
  orgId: string,
  roomIds: readonly string[],
): Promise<Map<string, Set<string>>> {
  const byRoom = new Map<string, Set<string>>();
  await Promise.all(
    roomIds.map(async (rid) => {
      try {
        const detail = await getRoom(orgId, rid);
        const live = new Set(
          (detail.presence ?? [])
            .filter((p) => LIVE_PRESENCE.has(p.state))
            .map((p) => p.employee_id),
        );
        byRoom.set(rid, live);
      } catch {
        // Ignore transient polling failures
      }
    }),
  );
  return byRoom;
}

/* ---------- Hosted BYOK Runner ---------- */

export type RunnerProvider = "openai" | "anthropic" | "gemini" | "openai_compatible";

export interface HostedRunnerConfig {
  id: string;
  employee_id: string;
  provider: RunnerProvider;
  provider_preset?: string | null;
  model: string;
  base_url: string | null;
  api_key_hint: string;
  system_prompt: string;
  max_tokens: number;
  monthly_budget_cents: number;
  status: "active" | "paused";
  created_at?: string;
  updated_at?: string;
}

export interface HostedRunnerResponse {
  runner: HostedRunnerConfig | null;
  plan_caps?: {
    max_runs_per_month: number;
    max_budget_cents: number;
  };
  month_usage?: {
    period_key: string;
    runs: number;
    cost_cents: number;
    org_runs: number;
    org_cost_cents: number;
  };
}

export interface UpsertHostedRunnerInput {
  provider: RunnerProvider;
  model: string;
  base_url?: string | null;
  api_key?: string;
  system_prompt?: string;
  max_tokens?: number;
  monthly_budget_cents?: number;
  status?: "active" | "paused";
}

export function getAgentRunner(orgId: string, employeeId: string) {
  return requestJson<HostedRunnerResponse>(orgPath(orgId, `agents/${enc(employeeId)}/runner`));
}

export function upsertAgentRunner(
  orgId: string,
  employeeId: string,
  input: UpsertHostedRunnerInput,
) {
  return requestJson<HostedRunnerConfig>(orgPath(orgId, `agents/${enc(employeeId)}/runner`), {
    method: "PUT",
    body: input,
    idempotencyKey: makeIdempotencyKey("runner"),
  });
}

export function deleteAgentRunner(orgId: string, employeeId: string) {
  return requestJson<{ ok: boolean; employee_id: string }>(
    orgPath(orgId, `agents/${enc(employeeId)}/runner`),
    { method: "DELETE" },
  );
}

/* ---------- Agent Push Targets ---------- */

export type PushTargetKind = "webhook" | "standard_webhooks" | "mcp_event" | "a2a_push" | "bot_api";
export type PushTargetSignatureFormat = "kumiro_v1" | "standard_webhooks";

export interface AgentPushTarget {
  id: string;
  kind: PushTargetKind;
  url: string;
  status: string;
  signature_format?: PushTargetSignatureFormat;
  consecutive_failures?: number;
  created_at?: string;
  updated_at?: string;
}

export interface CreatedPushTarget {
  id: string;
  employee_id: string;
  kind: PushTargetKind;
  url: string;
  status: string;
  signature_format?: PushTargetSignatureFormat;
  signing_secret: string;
}

export function listAgentPushTargets(orgId: string, employeeId: string) {
  return requestJson<{ targets: AgentPushTarget[] }>(
    orgPath(orgId, `agents/${enc(employeeId)}/push-targets`),
  );
}

export function createAgentPushTarget(
  orgId: string,
  employeeId: string,
  input: { kind: PushTargetKind; url: string; signature_format?: PushTargetSignatureFormat },
) {
  return requestJson<CreatedPushTarget>(orgPath(orgId, `agents/${enc(employeeId)}/push-targets`), {
    method: "POST",
    body: input,
    idempotencyKey: makeIdempotencyKey("pushtgt"),
  });
}

export function deleteAgentPushTarget(orgId: string, employeeId: string, targetId: string) {
  return requestJson<{ ok: boolean; id: string }>(
    orgPath(orgId, `agents/${enc(employeeId)}/push-targets/${enc(targetId)}`),
    { method: "DELETE" },
  );
}

/* ---------- Gateway Tokens (PAT) ---------- */

export interface GatewayTokenRecord {
  id: string;
  actor_type: string;
  actor_id: string;
  token_kind: string;
  token_prefix: string;
  scopes: string[];
  name: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

export function listGatewayTokens(orgId: string) {
  return requestJson<{ tokens: GatewayTokenRecord[] }>(`/orgs/${encodeURIComponent(orgId)}/tokens`);
}

export function revokeGatewayToken(orgId: string, tokenId: string) {
  return requestJson<{ ok?: boolean }>(
    `/orgs/${encodeURIComponent(orgId)}/tokens/${encodeURIComponent(tokenId)}`,
    { method: "DELETE" },
  );
}

/* ---------- Room Board Metadata (rank / due_at / blocked_by) ---------- */

export interface RoomBoardTaskMeta {
  task_id: string;
  rank: number;
  due_at: string | null;
  blocked_by: string[];
}

export function listRoomBoard(orgId: string, roomId: string) {
  return requestJson<{ tasks: RoomBoardTaskMeta[]; next_offset: number | null }>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/ops/board`,
  );
}

export async function createByokAgent(
  orgId: string,
  input: {
    displayName: string;
    presetId: string;
    provider: RunnerProvider;
    iconId: string;
    roleId: string;
    systemPrompt?: string;
    baseUrl?: string;
    model: string;
    apiKey: string;
    budgetUsd: string;
    roomId?: string | null;
  },
): Promise<string> {
  const empId = await provisionAgent(orgId, {
    displayName: input.displayName,
    prefix: "byok",
    roomId: input.roomId,
    metadata: {
      agent_kind: "byok",
      client_kind: input.presetId,
      template_id: input.roleId,
      avatar_key: input.iconId,
      system_prompt: input.systemPrompt || undefined,
    },
  });
  const usd = Number.parseFloat(input.budgetUsd);
  try {
    await upsertAgentRunner(orgId, empId, {
      provider: input.provider,
      model: input.model.trim(),
      base_url: input.provider === "openai_compatible" ? input.baseUrl?.trim() : undefined,
      api_key: input.apiKey.trim(),
      system_prompt: input.systemPrompt || undefined,
      monthly_budget_cents: Number.isFinite(usd) && usd > 0 ? Math.round(usd * 100) : 1000,
      status: "active",
    });
  } catch (err) {
    await deleteEmployee(orgId, empId).catch(() => {});
    throw err;
  }
  return empId;
}

export async function listEmployeeRoomIds(
  orgId: string,
  employeeId: string,
  rooms: ReadonlyArray<{ id: string }>,
): Promise<string[]> {
  const ids: string[] = [];
  await Promise.all(
    rooms.map(async (r) => {
      try {
        const d = await getRoom(orgId, r.id);
        if ((d.members ?? []).some((m) => m.employee_id === employeeId)) ids.push(r.id);
      } catch {
        // Ignore inaccessible room
      }
    }),
  );
  return ids;
}

export function startPresencePoll(
  orgId: string,
  targets: ReadonlyArray<readonly [entryId: string, employeeId: string, roomId: string]>,
  onUpdate: (liveByRoom: Map<string, Set<string>>) => void,
  intervalMs = 3000,
): () => void {
  let cancelled = false;
  const roomIds = [...new Set(targets.map((t) => t[2]).filter(Boolean))];
  const hasRoomless = targets.some((t) => !t[2]);
  const poll = async () => {
    const byRoom = await fetchLiveRoomPresence(orgId, roomIds);
    if (hasRoomless) {
      try {
        const items = await allItems((after) => listEmployees(orgId, after));
        const live = items
          .filter((e) => e.online && e.status !== "suspended" && e.status !== "tripped")
          .map((e) => e.id);
        byRoom.set("", new Set(live));
      } catch {
        // Ignore transient polling failures
      }
    }
    if (!cancelled) onUpdate(byRoom);
  };
  void poll();
  const timer = setInterval(() => void poll(), intervalMs);
  return () => {
    cancelled = true;
    clearInterval(timer);
  };
}

export type DrawerConfirmKind =
  | { kind: "suspend" | "delete" | "runner" }
  | { kind: "revoke"; token: GatewayTokenRecord }
  | { kind: "removeRoom"; roomId: string; roomName: string }
  | { kind: "deletePush"; targetId: string };

export function getDrawerConfirmCopy(
  c: DrawerConfirmKind | null,
  name: string,
  locale: Locale = "en",
) {
  const kind = c?.kind ?? "runner";
  const params =
    c?.kind === "revoke"
      ? { name, tokenName: c.token.name, tokenPrefix: c.token.token_prefix }
      : c?.kind === "removeRoom"
        ? { name, roomName: c.roomName }
        : { name };
  return formatDrawerConfirmCopy(kind, params, locale);
}

export async function runDrawerConfirmAction(
  orgId: string,
  employeeId: string,
  action: DrawerConfirmKind,
): Promise<void> {
  if (action.kind === "suspend") await suspendEmployee(orgId, employeeId);
  else if (action.kind === "delete") await deleteEmployee(orgId, employeeId);
  else if (action.kind === "revoke") await revokeGatewayToken(orgId, action.token.id);
  else if (action.kind === "removeRoom")
    await removeAgentFromRoom(orgId, action.roomId, employeeId);
  else if (action.kind === "deletePush")
    await deleteAgentPushTarget(orgId, employeeId, action.targetId);
  else await deleteAgentRunner(orgId, employeeId);
}

export async function safeLoad<T>(
  fn: () => Promise<T>,
  fallback: T,
): Promise<{ value: T; disabled: boolean }> {
  try {
    return { value: await fn(), disabled: false };
  } catch (err) {
    return { value: fallback, disabled: isFeatureDisabledError(err) };
  }
}

export function computeAvatarStatus(
  status: string,
  hasActiveSession: boolean,
  online?: boolean,
): "tripped" | "online" | "offline" {
  if (status === "tripped") return "tripped";
  if (status === "suspended") return "offline";
  return hasActiveSession || online ? "online" : "offline";
}

export function buildRunnerPatch(rf: {
  provider: RunnerProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
  budgetUsd: string;
}): UpsertHostedRunnerInput {
  const usd = Number.parseFloat(rf.budgetUsd);
  return {
    provider: rf.provider,
    model: rf.model.trim(),
    base_url: rf.provider === "openai_compatible" ? rf.baseUrl.trim() : undefined,
    api_key: rf.apiKey.trim() || undefined,
    monthly_budget_cents: Number.isFinite(usd) && usd > 0 ? Math.round(usd * 100) : 1000,
  };
}

export function formatRunnerBudget(cents?: number): string {
  return String(Math.max(1, Math.round((cents ?? 500) / 100)));
}

export function matchRunnerPresetId(
  rv: HostedRunnerConfig,
  presets: ReadonlyArray<{ id: string; provider: RunnerProvider; baseUrl?: string }>,
  fallback: string,
): string {
  return (
    presets.find(
      (p) =>
        p.id === rv.provider_preset ||
        (p.baseUrl && p.baseUrl === rv.base_url) ||
        (p.provider === rv.provider && !p.baseUrl),
    )?.id ?? fallback
  );
}

export function confirmResultMessage(
  c: DrawerConfirmKind,
  name: string,
  locale: Locale = "en",
): string {
  return formatConfirmResult(c.kind, name, locale);
}

export interface RunnerFormState {
  preset: string;
  provider: RunnerProvider;
  baseUrl: string;
  model: string;
  apiKey: string;
  budgetUsd: string;
}

export function profileFromEmployee(x: ExtendedEmployeeDetail) {
  return {
    name: x.display_name ?? "",
    description: x.description ?? "",
    systemPrompt: x.system_prompt ?? "",
    moderation: (x.moderation_mode ?? "auto") as ModerationMode,
  };
}

export function mergeRunnerForm(
  f: RunnerFormState,
  rv: HostedRunnerConfig,
  presets: ReadonlyArray<{ id: string; provider: RunnerProvider; baseUrl?: string }>,
): RunnerFormState {
  return {
    ...f,
    preset: matchRunnerPresetId(rv, presets, f.preset),
    provider: rv.provider,
    baseUrl: rv.base_url ?? "",
    model: rv.model,
    budgetUsd: formatRunnerBudget(rv.monthly_budget_cents),
  };
}

export interface DrawerData {
  roomIds: string[] | null;
  targets: AgentPushTarget[] | null;
  runner: HostedRunnerConfig | null | undefined;
  tokens: GatewayTokenRecord[] | null;
  off: Record<string, boolean>;
}

export const INIT_DRAWER_DATA: DrawerData = {
  roomIds: null,
  targets: null,
  runner: undefined,
  tokens: null,
  off: {},
};

export type DrawerSection = "rooms" | "push" | "runner" | "tokens";

export async function fetchDrawerSection(
  orgId: string,
  employeeId: string,
  section: DrawerSection,
  rooms: ReadonlyArray<{ id: string }>,
): Promise<Partial<DrawerData> & { offKey?: string; offVal?: boolean }> {
  if (section === "rooms") return { roomIds: await listEmployeeRoomIds(orgId, employeeId, rooms) };
  if (section === "push") {
    const r = await safeLoad(
      async () => (await listAgentPushTargets(orgId, employeeId)).targets ?? [],
      [],
    );
    return { targets: r.value, offKey: "push", offVal: r.disabled };
  }
  if (section === "runner") {
    const r = await safeLoad(
      async () => (await getAgentRunner(orgId, employeeId)).runner ?? null,
      null,
    );
    return { runner: r.value, offKey: "runner", offVal: r.disabled };
  }
  const r = await safeLoad(
    async () =>
      (await listGatewayTokens(orgId)).tokens?.filter(
        (tk) => tk.actor_id === employeeId && !tk.revoked_at,
      ) ?? [],
    [],
  );
  return { tokens: r.value, offKey: "tokens", offVal: r.disabled };
}
