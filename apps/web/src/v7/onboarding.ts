import {
  addRoomMember,
  allItems,
  createRoom,
  finishOnboardingAgent,
  listEmployees,
  listRooms,
  prepareOnboardingAgent,
} from "../api/kumiro";

export type Seat = { id: string; display_name: string };

export function readRooms(org: string) {
  return allItems((after) => listRooms(org, after));
}

export async function readSeats(org: string) {
  const employees = await allItems((after) => listEmployees(org, after));
  return employees.filter((employee) => employee.status !== "suspended");
}

function clearMarker(slot: string) {
  try {
    window.sessionStorage.removeItem(slot);
  } catch {
    // Storage can become unavailable while a request is in flight.
  }
}

// Preserve the server's idempotency key across a reload while a write is in flight.
// Only successful writes clear it. The room and employee lists remain authoritative.
async function retryable<T>(scope: string, fallback: string, write: (key: string) => Promise<T>) {
  const slot = `kumiro.connect.${scope}`;
  let key = fallback;
  try {
    key = window.sessionStorage.getItem(slot) || fallback;
    window.sessionStorage.setItem(slot, key);
  } catch {
    // Storage may be blocked. The mounted form still holds a stable key.
    return write(key);
  }
  const result = await write(key);
  clearMarker(slot);
  return result;
}

export async function firstRoom(org: string, name: string, key: string) {
  // The picker can outlive the original directory read, including after a lost POST response.
  const rooms = await readRooms(org);
  if (rooms.length) return { existing: rooms };
  const room = await retryable(`${org}.room`, `${key}_room`, (retryKey) =>
    createRoom(org, name, null, retryKey),
  );
  return { created: room };
}

export async function connectSeat(
  org: string,
  room: string,
  label: string,
  key: string,
  seat: Seat | undefined,
  remember: (agent: Seat) => void,
) {
  const scope = `${org}.${room}.agent`;
  const slot = `kumiro.connect.${scope}`;
  let pending: string | null = null;
  let pendingId: string | null = null;
  try {
    pending = window.sessionStorage.getItem(slot);
    if (seat && pending) pendingId = window.sessionStorage.getItem(`${slot}.id`);
  } catch {
    // If storage is disabled, the form can still reuse its selected seat.
  }
  const agent =
    seat ??
    (await retryable(scope, key, (retryKey) =>
      prepareOnboardingAgent(org, `${label} ${retryKey.slice(0, 4)}`, retryKey, (id) => {
        try {
          window.sessionStorage.setItem(`${slot}.id`, id);
        } catch {
          // No persistent resume marker is available in this browser.
        }
      }),
    ));
  if (seat && pending && pendingId === agent.id) {
    await finishOnboardingAgent(org, agent.id, pending);
    clearMarker(slot);
  }
  if (!seat || pending) clearMarker(`${slot}.id`);
  // A failed membership request must retry membership using this exact seat.
  remember(agent);
  await addRoomMember(org, room, agent.id);
  return agent;
}
