import {
  ApiError,
  addRoomMember,
  createRoom,
  issueAgentJoinCode,
  listEmployees,
  listRooms,
  listTasks,
  makeIdempotencyKey,
  postRoomMessage,
  prepareOnboardingAgent,
  requestJson,
  type EmployeeSummary,
  type RoomSummary,
  type TaskListItem,
} from "./kumiro";
import {
  getOrgPwaStatus,
  listRoomPushSubscriptions,
  subscribeRoomPush,
  unsubscribeRoomPush,
} from "../shared/pwa";

export {
  ApiError,
  addRoomMember,
  createRoom,
  issueAgentJoinCode,
  listEmployees,
  listRooms,
  listTasks,
  makeIdempotencyKey,
  postRoomMessage,
  postRoomMessage as postMessage,
  prepareOnboardingAgent,
};

export interface W6Dictionary {
  nav: {
    hub: string;
    onboardingV2: string;
    designSystem: string;
  };
  hub: {
    title: string;
    subtitle: string;
    searchLabel: string;
    roomsActive: string;
    tasksOpen: string;
    approvalsPending: string;
    pushTitle: string;
    pushEnable: string;
    pushDisable: string;
    emptyTitle: string;
    emptyBody: string;
  };
  onboarding: {
    title: string;
    subtitle: string;
    step1Title: string;
    step2Title: string;
    step3Title: string;
    step4Title: string;
    copyCommand: string;
    copied: string;
    sendFirstMessage: string;
    checklistTitle: string;
  };
  designSystem: {
    title: string;
    subtitle: string;
    tokensSection: string;
    componentsSection: string;
    motionSection: string;
    reducedMotionNotice: string;
  };
}

export const DEFAULT_W6_DICTIONARY: W6Dictionary = {
  nav: {
    hub: "Hub",
    onboardingV2: "Setup v2",
    designSystem: "Design",
  },
  hub: {
    title: "Workspace Hub",
    subtitle:
      "Org command center for active rooms, open tasks, pending approvals, and push alerts.",
    searchLabel: "Search rooms and quick actions",
    roomsActive: "Active Rooms",
    tasksOpen: "Open Tasks",
    approvalsPending: "Pending Approvals",
    pushTitle: "PWA Web Push",
    pushEnable: "Enable push alerts",
    pushDisable: "Disable push alerts",
    emptyTitle: "No rooms yet",
    emptyBody: "Launch your first collaborative agent room using the 4-step starter pack flow.",
  },
  onboarding: {
    title: "Starter Pack Onboarding",
    subtitle: "Set up a workspace pack, connect an MCP agent, and send your first prompt.",
    step1Title: "1. Workspace identity",
    step2Title: "2. Choose starter pack",
    step3Title: "3. Invite MCP agent",
    step4Title: "4. Launch checklist",
    copyCommand: "Copy command",
    copied: "Copied",
    sendFirstMessage: "Send starter prompt",
    checklistTitle: "Launch checklist",
  },
  designSystem: {
    title: "Design System Showcase",
    subtitle: "Semantic tokens, surface scales, badges, and reduced-motion-aware agent states.",
    tokensSection: "Semantic Color Tokens",
    componentsSection: "Components & Badges",
    motionSection: "Agent Motion States",
    reducedMotionNotice: "Reduced motion preference detected — transitions stay calm and minimal.",
  },
};

export function readW6Text(t: unknown): W6Dictionary {
  const maybe = (t as { w6?: Partial<W6Dictionary> } | null | undefined)?.w6;
  return {
    nav: { ...DEFAULT_W6_DICTIONARY.nav, ...maybe?.nav },
    hub: { ...DEFAULT_W6_DICTIONARY.hub, ...maybe?.hub },
    onboarding: { ...DEFAULT_W6_DICTIONARY.onboarding, ...maybe?.onboarding },
    designSystem: { ...DEFAULT_W6_DICTIONARY.designSystem, ...maybe?.designSystem },
  };
}

export interface PwaStatus {
  enabled: boolean;
  vapid_public_key?: string | null;
  push_supported?: boolean;
  subscribed?: boolean;
  reason?: string | null;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  room_id?: string | null;
  user_id?: string | null;
  status?: string;
  created_at?: string;
}

export interface ApprovalSummaryResult {
  pendingCount: number;
  items: Array<Record<string, unknown>>;
}

export interface HubSummary {
  rooms: RoomSummary[];
  tasks: TaskListItem[];
  openTaskCount: number;
  pendingApprovalsCount: number;
  employees: EmployeeSummary[];
  activeAgentsCount: number;
  pwaStatus: PwaStatus;
  partialErrors: string[];
}

export async function getPwaStatus(orgId: string): Promise<PwaStatus> {
  try {
    const res = await getOrgPwaStatus(orgId);
    return {
      enabled: Boolean(res?.enabled),
      vapid_public_key: typeof res?.vapidPublicKey === "string" ? res.vapidPublicKey : null,
      push_supported: Boolean(res?.enabled && res?.vapidConfigured),
      subscribed: Boolean(res?.subscribed),
      reason: res?.vapidConfigured ? null : "vapid_not_configured",
    };
  } catch (err) {
    if (
      err instanceof ApiError &&
      (err.status === 404 || err.status === 501 || err.status === 403)
    ) {
      return {
        enabled: false,
        vapid_public_key: null,
        push_supported: false,
        subscribed: false,
        reason: err.code,
      };
    }
    throw err;
  }
}

export async function listPushSubscriptions(
  orgId: string,
  roomId: string,
): Promise<{ items: PushSubscriptionRecord[] }> {
  const res = await listRoomPushSubscriptions(orgId, roomId);
  const items: PushSubscriptionRecord[] = (res.subscriptions ?? []).map((sub) => ({
    id: sub.id,
    endpoint: sub.host,
    room_id: roomId,
    status: "active",
    created_at: sub.updated_at ?? undefined,
  }));
  return { items };
}

export interface SubscribePushInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  triggers?: Array<"mention" | "approval" | "sla_breach">;
}

export async function subscribe(orgId: string, roomId: string, input: SubscribePushInput) {
  const res = await subscribeRoomPush(orgId, roomId, {
    endpoint: input.endpoint,
    keys: input.keys,
    triggers: input.triggers,
  });
  const sub = res.subscription;
  return {
    id: sub.id,
    subscription: {
      id: sub.id,
      endpoint: sub.host,
      room_id: roomId,
      status: "active",
      created_at: sub.updated_at ?? undefined,
    } satisfies PushSubscriptionRecord,
  };
}

export function unsubscribe(orgId: string, roomId: string) {
  return unsubscribeRoomPush(orgId, roomId);
}

export async function listApprovals(orgId: string): Promise<ApprovalSummaryResult> {
  const res = await requestJson<{
    pending_workflows?: Array<Record<string, unknown>>;
    pending?: Array<Record<string, unknown>>;
    items?: Array<Record<string, unknown>>;
    approvals?: Array<Record<string, unknown>>;
  }>(`/orgs/${encodeURIComponent(orgId)}/approvals`);
  const pending = Array.isArray(res?.pending_workflows)
    ? res.pending_workflows
    : Array.isArray(res?.pending)
      ? res.pending
      : Array.isArray(res?.items)
        ? res.items
        : Array.isArray(res?.approvals)
          ? res.approvals
          : [];
  return {
    pendingCount: pending.length,
    items: pending,
  };
}

export async function loadHubSummary(orgId: string): Promise<HubSummary> {
  const [roomsRes, tasksRes, approvalsRes, employeesRes, pwaRes] = await Promise.allSettled([
    listRooms(orgId),
    listTasks(orgId),
    listApprovals(orgId),
    listEmployees(orgId),
    getPwaStatus(orgId),
  ]);

  const partialErrors: string[] = [];

  const rooms =
    roomsRes.status === "fulfilled" && Array.isArray(roomsRes.value?.items)
      ? roomsRes.value.items
      : [];
  if (roomsRes.status === "rejected") partialErrors.push("rooms");

  const tasks =
    tasksRes.status === "fulfilled" && Array.isArray(tasksRes.value?.items)
      ? tasksRes.value.items
      : [];
  if (tasksRes.status === "rejected") partialErrors.push("tasks");

  const openTaskCount = tasks.filter(
    (task) =>
      !["approved", "completed", "cancelled", "failed", "expired", "done", "closed"].includes(
        String(task.state ?? "").toLowerCase(),
      ),
  ).length;

  const pendingApprovalsCount =
    approvalsRes.status === "fulfilled" ? approvalsRes.value.pendingCount : 0;
  if (approvalsRes.status === "rejected") partialErrors.push("approvals");

  const employees =
    employeesRes.status === "fulfilled" && Array.isArray(employeesRes.value?.items)
      ? employeesRes.value.items
      : [];
  if (employeesRes.status === "rejected") partialErrors.push("employees");

  const activeAgentsCount = employees.filter(
    (e) => e.online || String(e.status ?? "").toLowerCase() === "active",
  ).length;

  const pwaStatus: PwaStatus =
    pwaRes.status === "fulfilled"
      ? pwaRes.value
      : { enabled: false, push_supported: false, subscribed: false, reason: "unavailable" };
  if (pwaRes.status === "rejected") partialErrors.push("pwa");

  return {
    rooms,
    tasks,
    openTaskCount,
    pendingApprovalsCount,
    employees,
    activeAgentsCount,
    pwaStatus,
    partialErrors,
  };
}
