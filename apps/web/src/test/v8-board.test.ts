import { expect, it } from "vitest";
import { allowedBoardMoves } from "../shared/TaskBoard";
import { TASK_STATES } from "../../../../packages/domain/src/task-machine";
it("uses actual business states including BLOCKED and never permits jumping to completion", () => {
  expect(TASK_STATES).toContain("BLOCKED");
  const task = { id: "placeholder-task", title: "Placeholder", status: "WORKING", blocked_by: [] };
  expect(allowedBoardMoves(task)).toEqual(["REVIEW"]);
  expect(allowedBoardMoves({ ...task, status: "ACKNOWLEDGED" })).toEqual(["WORKING"]);
  expect(allowedBoardMoves({ ...task, status: "REVIEW" })).toEqual(["REVISION", "APPROVED"]);
  expect(allowedBoardMoves({ ...task, status: "BLOCKED" })).toEqual([]);
  expect(allowedBoardMoves({ ...task, status: "COMPLETED" })).toEqual([]);
  expect(allowedBoardMoves({ ...task, blocked_by: ["placeholder-parent"] })).toEqual([]);
  expect(allowedBoardMoves({ ...task, status: "IN_PROGRESS" })).toEqual([]);
});
