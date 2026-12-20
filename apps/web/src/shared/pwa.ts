import { requestJson } from "../api/kumiro";

export type PushTrigger = "mention" | "approval" | "sla_breach";

export interface PwaNotificationCapability {
  serviceWorkerSupported: boolean;
  pushManagerSupported: boolean;
  notificationsSupported: boolean;
  permission: NotificationPermission | "unsupported";
  standalone: boolean;
}

export interface OrgPwaStatusResponse {
  ok: true;
  enabled: boolean;
  vapidConfigured: boolean;
  vapidPublicKey?: string | null;
  subscribed?: boolean;
  pushCount: number;
}

export interface RoomPushSubscriptionSummary {
  id: string;
  host: string;
  triggers: PushTrigger[];
  updated_at: string | null;
}

export interface RoomPushSubscriptionsResponse {
  ok: true;
  subscriptions: RoomPushSubscriptionSummary[];
}

export interface PushSubscribePayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  triggers?: PushTrigger[];
}

export interface PushSubscribeResponse {
  ok: true;
  subscription: RoomPushSubscriptionSummary;
}

export interface PushUnsubscribeResponse {
  ok: true;
  removed: boolean;
}

export interface PushDispatchPreviewPayload {
  kind: PushTrigger;
  title: string;
  body: string;
}

export interface PushDispatchPreviewResponse {
  ok: true;
  kind: PushTrigger;
  title: string;
  delivered_preview_count: number;
  includes_self?: boolean;
  hosts_summary: Record<string, number>;
}

/** Returns current browser PWA, Service Worker, and Web Push notification capabilities. */
export function getPwaNotificationCapability(): PwaNotificationCapability {
  if (typeof window === "undefined") {
    return {
      serviceWorkerSupported: false,
      pushManagerSupported: false,
      notificationsSupported: false,
      permission: "unsupported",
      standalone: false,
    };
  }
  const serviceWorkerSupported = "serviceWorker" in navigator;
  const pushManagerSupported = "PushManager" in window;
  const notificationsSupported = "Notification" in window;
  const permission: NotificationPermission | "unsupported" = notificationsSupported
    ? Notification.permission
    : "unsupported";
  const standalone =
    (typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches) ||
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);

  return {
    serviceWorkerSupported,
    pushManagerSupported,
    notificationsSupported,
    permission,
    standalone,
  };
}

/** Registers the Kumiro static service worker when running in a secure browser context. */
export async function registerKumiroServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined" || !("serviceWorker" in navigator) || !window.location) {
    return null;
  }
  const { protocol, hostname } = window.location;
  const isLocalhost = hostname === "127.0.0.1" || hostname === "localhost";
  if (protocol !== "https:" && !isLocalhost) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  } catch {
    return null;
  }
}

/**
 * Waits for `navigator.serviceWorker.ready` bounded by `timeoutMs`, returning `null`
 * if Service Workers are unavailable, rejected, or fail to activate in time.
 */
export async function waitForServiceWorkerReady(
  timeoutMs = 4000,
): Promise<ServiceWorkerRegistration | null> {
  if (
    typeof window === "undefined" ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  ) {
    return null;
  }
  const readyPromise = navigator.serviceWorker?.ready;
  if (!readyPromise || typeof readyPromise.then !== "function") {
    return null;
  }
  const boundedMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 4000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<ServiceWorkerRegistration | null>([
      readyPromise.catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), boundedMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function getOrgPwaStatus(orgId: string): Promise<OrgPwaStatusResponse> {
  return requestJson<OrgPwaStatusResponse>(`/orgs/${encodeURIComponent(orgId)}/pwa/status`);
}

export function listRoomPushSubscriptions(
  orgId: string,
  roomId: string,
): Promise<RoomPushSubscriptionsResponse> {
  return requestJson<RoomPushSubscriptionsResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/push/subscriptions`,
  );
}

export function subscribeRoomPush(
  orgId: string,
  roomId: string,
  payload: PushSubscribePayload,
): Promise<PushSubscribeResponse> {
  return requestJson<PushSubscribeResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/push/subscribe`,
    {
      method: "POST",
      body: payload,
    },
  );
}

export function unsubscribeRoomPush(
  orgId: string,
  roomId: string,
): Promise<PushUnsubscribeResponse> {
  return requestJson<PushUnsubscribeResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/push/unsubscribe`,
    {
      method: "DELETE",
    },
  );
}

export function previewRoomPushDispatch(
  orgId: string,
  roomId: string,
  payload: PushDispatchPreviewPayload,
): Promise<PushDispatchPreviewResponse> {
  return requestJson<PushDispatchPreviewResponse>(
    `/orgs/${encodeURIComponent(orgId)}/rooms/${encodeURIComponent(roomId)}/push/dispatch-preview`,
    {
      method: "POST",
      body: payload,
    },
  );
}
