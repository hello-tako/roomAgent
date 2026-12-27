export const MAX_WAITERS_PER_ROOM = 50;
export const MIN_POLL_INTERVAL_MS = 250;

export const activeWaitersByRoom = new Map<string, Set<string>>();

export function activeRoomWaitersForTest(roomId: string): number {
  const direct = activeWaitersByRoom.get(roomId);
  if (direct) {
    return direct.size;
  }
  let count = 0;
  const suffix = `:${roomId}`;
  for (const [key, set] of activeWaitersByRoom) {
    if (key.endsWith(suffix)) {
      count += set.size;
    }
  }
  return count;
}
