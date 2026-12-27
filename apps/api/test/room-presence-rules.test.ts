import { expect, it } from "vitest";
import {
  decayedPresence,
  IDLE_DECAY_MS,
  OFFLINE_DECAY_MS,
  presenceDecayDueAt,
} from "../../../durable-objects/room/src/room-presence";

it("keeps the decay windows unchanged", () => {
  expect(IDLE_DECAY_MS).toBe(90_000);
  expect(OFFLINE_DECAY_MS).toBe(300_000);
});

it("online decays to idle, then everyone decays to offline", () => {
  expect(decayedPresence("online", IDLE_DECAY_MS - 1)).toBeNull();
  expect(decayedPresence("online", IDLE_DECAY_MS)).toBe("idle");
  expect(decayedPresence("idle", IDLE_DECAY_MS)).toBeNull();
  expect(decayedPresence("overloaded", IDLE_DECAY_MS)).toBeNull();
  expect(decayedPresence("online", OFFLINE_DECAY_MS)).toBe("offline");
  expect(decayedPresence("idle", OFFLINE_DECAY_MS)).toBe("offline");
  expect(decayedPresence("overloaded", OFFLINE_DECAY_MS)).toBe("offline");
  expect(decayedPresence("offline", OFFLINE_DECAY_MS)).toBeNull();
});

it("schedules the next decay step from the last heartbeat", () => {
  expect(presenceDecayDueAt("online", 1_000)).toBe(1_000 + IDLE_DECAY_MS);
  expect(presenceDecayDueAt("idle", 1_000)).toBe(1_000 + OFFLINE_DECAY_MS);
  expect(presenceDecayDueAt("overloaded", 1_000)).toBe(1_000 + OFFLINE_DECAY_MS);
});
