import { useState, useRef, useEffect } from "react";
import { m } from "motion/react";
import {
  TASK_STATES,
  nextTaskState,
  isTaskState,
  type TaskCommandName,
} from "../../../../packages/domain/src/task-machine";
import { errorText } from "../api/kumiro";
import { duration, useReducedMotion } from "./motion/tokens";
import "./task-board.css";
export type BoardTask = { id: string; title: string; status: string; blocked_by: string[] };
export const boardCommands: Record<string, TaskCommandName> = {
  QUEUED: "resume",
  DELIVERED: "deliver",
  ACKNOWLEDGED: "ack",
  WORKING: "start",
  REVIEW: "submit",
  REVISION: "request_revision",
  APPROVED: "approve",
  COMPLETED: "complete",
};
export function allowedBoardMoves(task: BoardTask) {
  if (task.blocked_by.length || !isTaskState(task.status)) return [];
  return Object.entries(boardCommands)
    .filter(
      ([target, command]) =>
        target !== task.status &&
        nextTaskState(isTaskState(task.status) ? task.status : null, command) === target,
    )
    .map(([target]) => target);
}
export function TaskBoard({
  tasks,
  move,
  limit,
}: {
  tasks: BoardTask[];
  move: (task: BoardTask, status: string) => Promise<string>;
  limit?: boolean;
}) {
  const reduced = useReducedMotion();
  const root = useRef<HTMLDivElement>(null);
  const focusTask = useRef<string | null>(null);
  useEffect(() => {
    if (pending || !focusTask.current) return;
    const id = focusTask.current;
    root.current?.querySelectorAll?.<HTMLSelectElement>("select").forEach((select) => {
      if (select.dataset.taskId === id) select.focus();
    });
    focusTask.current = null;
  });
  const [pending, setPending] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [confirmed, setConfirmed] = useState<Record<string, { from: string; to: string }>>({});
  async function update(task: BoardTask, status: string) {
    if (pending || !allowedBoardMoves(task).includes(status)) return;
    focusTask.current = task.id;
    setPending(task.id);
    setError("");
    try {
      const actual = await move(task, status);
      setConfirmed((old) => ({ ...old, [task.id]: { from: task.status, to: actual } }));
    } catch (reason) {
      setError(errorText(reason, "Could not move task. Try again."));
    } finally {
      setPending(null);
      setDragging(null);
    }
  }
  const current = tasks.map((task) => ({
    ...task,
    status: confirmed[task.id]?.from === task.status ? confirmed[task.id]!.to : task.status,
  }));
  const dragged = current.find((task) => task.id === dragging);
  const columns = TASK_STATES.filter(
    (state) =>
      ["QUEUED", "WORKING", "REVIEW", "COMPLETED", "BLOCKED"].includes(state) ||
      current.some((task) => task.status === state) ||
      (dragged && allowedBoardMoves(dragged).includes(state)),
  );
  return (
    <div className="v8-board-wrap" ref={root}>
      {limit && <p>First 100 tasks</p>}
      {error && (
        <p role="alert" className="v8-board-error">
          {error}
        </p>
      )}
      <div className="v8-board" aria-label="Task board">
        {columns.map((state) => (
          <section
            key={state}
            aria-label={state}
            className="v8-board-column"
            onDragOver={(event) => {
              if (dragged && allowedBoardMoves(dragged).includes(state) && !pending)
                event.preventDefault();
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (dragged) void update(dragged, state);
            }}
            data-drop-enabled={!!dragged && allowedBoardMoves(dragged).includes(state)}
          >
            <h3>
              {state} <span>{current.filter((task) => task.status === state).length}</span>
            </h3>
            {current
              .filter((task) => task.status === state)
              .map((task) => (
                <m.div
                  key={task.id}
                  layoutId={`task-${task.id}`}
                  layout={reduced ? false : "position"}
                  transition={{ duration: duration.slow }}
                  className="v8-board-card"
                  draggable={!pending && !!allowedBoardMoves(task).length}
                  onDragStartCapture={(event) => {
                    event.dataTransfer.setData("text/plain", task.id);
                    setDragging(task.id);
                  }}
                  onDragEndCapture={() => setDragging(null)}
                  aria-busy={pending === task.id}
                >
                  <b>{task.title}</b>
                  <small>{task.status}</small>
                  {!!task.blocked_by.length && (
                    <small>BLOCKED · {task.blocked_by.length} dependencies</small>
                  )}
                  {!!allowedBoardMoves(task).length && (
                    <select
                      data-task-id={task.id}
                      aria-label={`Move ${task.title}`}
                      disabled={!!pending}
                      value={task.status}
                      onChange={(event) => void update(task, event.target.value)}
                    >
                      <option value={task.status}>{task.status}</option>
                      {allowedBoardMoves(task).map((target) => (
                        <option key={target} value={target}>
                          {target}
                        </option>
                      ))}
                    </select>
                  )}
                  {pending === task.id && <small role="status">Waiting for server…</small>}
                </m.div>
              ))}
          </section>
        ))}
      </div>
    </div>
  );
}
