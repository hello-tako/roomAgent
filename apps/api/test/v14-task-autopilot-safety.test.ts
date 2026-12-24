import { describe, expect, it } from "vitest";
import {
  configModeToRoomDoMode,
  roomDoModeToConfigMode,
  selectSkillAutoClaimWinner,
} from "../src/v14-agent-os";

describe("task autopilot safety", () => {
  it("selects exactly one deterministic winner under concurrent-equivalent requests", () => {
    const candidates = [
      {
        employee_id: "emp_00000000000000000000000000000002",
        skills: ["typescript", "review"],
        autonomy_mode: "skill_auto_claim" as const,
        priority: 50,
        active_work_count: 0,
      },
      {
        employee_id: "emp_00000000000000000000000000000001",
        skills: ["typescript", "review"],
        autonomy_mode: "skill_auto_claim" as const,
        priority: 50,
        active_work_count: 0,
      },
    ];
    const first = selectSkillAutoClaimWinner(candidates, ["typescript", "review"]);
    const replay = selectSkillAutoClaimWinner([...candidates].reverse(), ["typescript", "review"]);
    expect(first).not.toBeNull();
    expect(replay).toEqual(first);
    expect(first?.employee_id).toBe(candidates[1]!.employee_id);
  });

  it("excludes muted and mention-only members from auto-claim", () => {
    expect(
      selectSkillAutoClaimWinner(
        [
          {
            employee_id: "emp_00000000000000000000000000000001",
            skills: ["typescript"],
            autonomy_mode: "mention_only",
            priority: 100,
            active_work_count: 0,
          },
          {
            employee_id: "emp_00000000000000000000000000000002",
            skills: ["typescript"],
            autonomy_mode: "skill_auto_claim",
            priority: 1,
            active_work_count: 0,
            muted: true,
          },
        ],
        ["typescript"],
      ),
    ).toBeNull();
  });

  it("keeps RoomDO mode conversion one-to-one", () => {
    expect(configModeToRoomDoMode("assist")).toBe("L1");
    expect(configModeToRoomDoMode("guided")).toBe("L2");
    expect(configModeToRoomDoMode("full_autopilot")).toBe("L3");
    expect(roomDoModeToConfigMode("L1")).toBe("assist");
    expect(roomDoModeToConfigMode("L2")).toBe("guided");
    expect(roomDoModeToConfigMode("L3")).toBe("full_autopilot");
  });
});
