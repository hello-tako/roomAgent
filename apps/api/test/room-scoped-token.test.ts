import { describe, expect, it } from "vitest";
import {
  gateRoomScopedBearer,
  isRoomTokensEnabled,
  signRoomToken,
  verifyRoomToken,
} from "../src/room-scoped-token";

const claims = { room: "room_a", sub: "agent_1", scopes: ["post"], exp: 2000 };

describe("room scoped token", () => {
  it("flag default off", () => {
    expect(isRoomTokensEnabled({})).toBe(false);
    expect(isRoomTokensEnabled({ KUMIRO_V14_ROOM_TOKENS: "1" })).toBe(true);
  });
  it("round trips and enforces room, scope, expiry, tamper", async () => {
    const t = await signRoomToken("s", claims, 1000);
    expect(await verifyRoomToken("s", t, { room: "room_a", scope: "post" }, 1500)).toEqual(claims);
    expect(await verifyRoomToken("s", t, { room: "room_b" }, 1500)).toBeNull();
    expect(await verifyRoomToken("s", t, { room: "room_a", scope: "admin" }, 1500)).toBeNull();
    expect(await verifyRoomToken("s", t, { room: "room_a" }, 2000)).toBeNull();
    expect(await verifyRoomToken("x", t, { room: "room_a" }, 1500)).toBeNull();
    expect(await verifyRoomToken("s", t.slice(0, -2) + "AA", { room: "room_a" }, 1500)).toBeNull();
  });
  it("rejects bad ttl", async () => {
    await expect(signRoomToken("s", { ...claims, exp: 999 }, 1000)).rejects.toThrow();
    await expect(signRoomToken("s", { ...claims, exp: 1000 + 90000 }, 1000)).rejects.toThrow();
  });
  it("gate hook skips unless flag+secret+prefix, else verifies", async () => {
    const fixture = "placeholder-fixture-secret";
    const t = await signRoomToken(fixture, claims, 1000);
    const on = { KUMIRO_V14_ROOM_TOKENS: "1", KUMIRO_ROOM_TOKEN_SECRET: fixture };
    const auth = `Bearer ${t}`;
    expect((await gateRoomScopedBearer({}, auth, { room: "room_a" }, 1500)).decision).toBe("SKIP");
    expect(
      (await gateRoomScopedBearer({ KUMIRO_V14_ROOM_TOKENS: "1" }, auth, { room: "room_a" }, 1500))
        .decision,
    ).toBe("SKIP");
    expect(
      (await gateRoomScopedBearer(on, "Bearer kmr_pat_x", { room: "room_a" }, 1500)).decision,
    ).toBe("SKIP");
    expect((await gateRoomScopedBearer(on, auth, { room: "room_a" }, 1500)).decision).toBe("ALLOW");
    expect((await gateRoomScopedBearer(on, auth, { room: "room_b" }, 1500)).decision).toBe("DENY");
  });
});
