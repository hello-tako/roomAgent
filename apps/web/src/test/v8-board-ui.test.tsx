import { act } from "react";
import { expect, it, vi } from "vitest";
import { MotionProvider } from "../shared/motion";
import { TaskBoard } from "../shared/TaskBoard";
import { mountHost, type Host } from "./react-host";

async function changeSelect(container: Host, select: Host, value: string) {
  select.value = value;
  const event = new Event("change", { bubbles: true });
  Object.defineProperty(event, "target", { value: select });
  await act(async () => {
    container.dispatchEvent(event);
  });
}

it("moves a task card after server confirmation and shows BLOCKED tasks", async () => {
  const move = vi.fn(async (_task, status: string) => status);
  const { container, root } = mountHost();
  const tasks = [
    { id: "placeholder-t1", title: "Ship checkout guard", status: "WORKING", blocked_by: [] },
    {
      id: "placeholder-t2",
      title: "Deploy after review",
      status: "BLOCKED",
      blocked_by: ["placeholder-t1"],
    },
  ];
  await act(async () =>
    root.render(
      <MotionProvider>
        <TaskBoard tasks={tasks} move={move} />
      </MotionProvider>,
    ),
  );
  expect(container.text()).toContain("BLOCKED · 1 dependencies");
  const select = container
    .all()
    .find((n) => n.tagName === "select" && n.attributes["data-task-id"] === "placeholder-t1");
  expect(select).toBeDefined();
  await changeSelect(container, select!, "REVIEW");
  expect(move).toHaveBeenCalledWith(expect.objectContaining({ id: "placeholder-t1" }), "REVIEW");
  const reviewCol = container
    .all()
    .find((n) => n.tagName === "section" && n.attributes["aria-label"] === "REVIEW");
  expect(reviewCol?.text()).toContain("Ship checkout guard");
  await act(async () => root.unmount());
});

it("reverts the task card to its original column and shows an alert when server rejects", async () => {
  const move = vi.fn(async () => {
    throw new Error("Transition denied by server policy");
  });
  const { container, root } = mountHost();
  const tasks = [
    { id: "placeholder-t3", title: "Guard retries", status: "WORKING", blocked_by: [] },
  ];
  await act(async () =>
    root.render(
      <MotionProvider>
        <TaskBoard tasks={tasks} move={move} />
      </MotionProvider>,
    ),
  );
  const select = container
    .all()
    .find((n) => n.tagName === "select" && n.attributes["data-task-id"] === "placeholder-t3");
  expect(select).toBeDefined();
  await changeSelect(container, select!, "REVIEW");
  const alert = container.all().find((n) => n.attributes.role === "alert");
  expect(alert?.text()).toContain("Transition denied by server policy");
  const workingCol = container
    .all()
    .find((n) => n.tagName === "section" && n.attributes["aria-label"] === "WORKING");
  expect(workingCol?.text()).toContain("Guard retries");
  await act(async () => root.unmount());
});
