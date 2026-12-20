import { expect, it } from "vitest";
import { routeWakeTargets } from "../src/index.js";

it("assigns unowned skill work to the least-loaded eligible agent", () => {
  const event = {
    type: "task.created",
    seq: 4,
    room_id: "room_1",
    actor_id: "emp_owner",
    actor_type: "human",
    data: { state: "CREATED", skills_required: ["typescript"] },
  };
  expect(
    routeWakeTargets(event, {
      agents: [
        { employee_id: "emp_busy", skills: ["typescript"], status: "busy", active_work_count: 0 },
        { employee_id: "emp_b", skills: ["typescript"], status: "idle", active_work_count: 2 },
        { employee_id: "emp_a", skills: ["typescript"], status: "idle", active_work_count: 1 },
      ],
    }),
  ).toMatchObject([{ employee_id: "emp_a", reason: "auto_claim" }]);
});

it("routes an unowned unblocked downstream task by priority, then load", () => {
  const event = {
    type: "task.completed",
    seq: 5,
    room_id: "room_1",
    actor_id: "emp_owner",
    actor_type: "employee",
    data: {
      downstream_tasks: [{ task_id: "child", ready: true, skills_required: ["review"] }],
    },
  };
  expect(
    routeWakeTargets(event, {
      agents: [
        {
          employee_id: "emp_low",
          skills: ["review"],
          status: "idle",
          priority: 1,
          active_work_count: 0,
        },
        {
          employee_id: "emp_high_busy",
          skills: ["review"],
          status: "busy",
          priority: 9,
          active_work_count: 0,
        },
        {
          employee_id: "emp_high",
          skills: ["review"],
          status: "online",
          priority: 9,
          active_work_count: 2,
        },
        {
          employee_id: "emp_high_idle",
          skills: ["review"],
          status: "idle",
          priority: 9,
          active_work_count: 1,
        },
      ],
    }),
  ).toMatchObject([{ employee_id: "emp_high_idle", reason: "auto_claim" }]);
});

it("auto-claims a task.created event with JSON skill metadata", () => {
  const event = {
    type: "task.created",
    seq: 6,
    room_id: "room_1",
    actor_id: "emp_planner",
    actor_type: "employee",
    data: {
      state: "CREATED",
      assignee_id: null,
      dependencies_completed: true,
      skills_required_json: '["TypeScript"]',
    },
  };
  expect(
    routeWakeTargets(event, {
      agents: [{ employee_id: "emp_coder", skills: ["typescript"], status: "idle" }],
    }),
  ).toMatchObject([{ employee_id: "emp_coder", reason: "auto_claim" }]);
});
