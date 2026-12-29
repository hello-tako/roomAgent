// Pure delivery status/mode helpers split out of room-do.ts (V14 S4). No behavior change.

export type DeliveryStatus = "delivered" | "seen" | "working" | "done" | "failed";
export type DeliveryMode = "push" | "stream" | "bridge" | "hosted_runner" | "manual";

export const DELIVERY_RANK: Record<DeliveryStatus, number> = {
  delivered: 0,
  seen: 1,
  working: 2,
  done: 3,
  failed: 3,
};

export const VALID_DELIVERY_MODES = new Set<DeliveryMode>([
  "push",
  "stream",
  "bridge",
  "hosted_runner",
  "manual",
]);

export const asDeliveryMode = (raw: unknown): DeliveryMode =>
  typeof raw === "string" && VALID_DELIVERY_MODES.has(raw as DeliveryMode)
    ? (raw as DeliveryMode)
    : "stream";

export const MODE_PRIORITY: Record<DeliveryMode, number> = {
  hosted_runner: 0,
  push: 1,
  bridge: 2,
  stream: 3,
  manual: 99,
};
