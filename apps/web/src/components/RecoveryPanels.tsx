import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  ApiError,
  fetchMe,
  getGraph,
  getMemory,
  resetBreaker,
  updateGraph,
  type EmployeeDetail,
} from "../api";
import { actionRights } from "../permissions";
const panel = "rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-sm";
const btn = "rounded border border-[var(--border-default)] px-2 py-1 text-xs";
function useRights(org: string) {
  const q = useQuery({ queryKey: ["me", org], queryFn: () => fetchMe(org) });
  return actionRights(q.data?.permissions ?? [], q.data?.owner ?? false);
}
export function MemoryPanel({ org, id }: { org: string; id: string }) {
  const q = useQuery({
    queryKey: ["memory", org, id],
    queryFn: () => getMemory(org, id),
    refetchInterval: 5000,
  });
  return (
    <section aria-label="Room memory" className={panel}>
      <h3>Room memory</h3>
      {q.isError ? (
        <p role="alert">Memory unavailable.</p>
      ) : !q.data ? (
        <p>Loading notes…</p>
      ) : q.data.notes.length === 0 ? (
        <p>No shared notes yet.</p>
      ) : (
        q.data.notes.map((n) => (
          <article key={n.id} className="mt-3">
            <small>
              {n.kind}
              {n.superseded_by ? " · Superseded" : ""}
            </small>
            <p className={n.superseded_by ? "text-[var(--text-muted)] line-through" : ""}>
              {n.body}
            </p>
          </article>
        ))
      )}
    </section>
  );
}
export function DagPanel({ org, id }: { org: string; id: string }) {
  const q = useQuery({
    queryKey: ["graph", org, id],
    queryFn: () => getGraph(org, id),
    retry: false,
    refetchInterval: 5000,
  });
  const rights = useRights(org);
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const m = useMutation({
    mutationFn: (action: "unblock" | "cancel-subtree") => updateGraph(org, id, action),
    onSuccess: () => {
      setConfirm(false);
      void client.invalidateQueries({ queryKey: ["graph", org] });
      void client.invalidateQueries({ queryKey: ["tasks", org] });
    },
  });
  if (q.error instanceof ApiError && q.error.status === 404) return null;
  if (q.isError) return <p role="alert">Dependency graph unavailable.</p>;
  if (!q.data) return null;
  const { nodes, edges } = q.data;
  return (
    <section className={panel} aria-label="Dependency graph">
      <h3 className="font-semibold">Dependency graph</h3>
      <ol className="flex flex-wrap gap-2 py-2">
        {nodes.map((n) => (
          <li key={n.id} className={panel}>
            <strong>{n.title}</strong>
            <div>
              <span
                className={
                  n.state === "COMPLETED" || n.state === "DONE"
                    ? "text-[var(--status-success,#22845b)]"
                    : n.state === "FAILED" || n.state === "CANCELLED"
                      ? "text-[var(--status-danger,#bf4444)]"
                      : n.state === "BLOCKED" || n.state === "PAUSED"
                        ? "text-[var(--status-warning,#a96b08)]"
                        : "text-[var(--accent)]"
                }
              >
                {n.state}
              </span>
            </div>
            <small>
              {edges
                .filter((e) => e.to === n.id)
                .map((e) => nodes.find((p) => p.id === e.from)?.title ?? e.from)
                .join(" + ") || "Start"}{" "}
              → {n.key}
            </small>
          </li>
        ))}
      </ol>
      <div className="flex gap-2">
        {rights.unblock && (
          <button className={btn} disabled={m.isPending} onClick={() => m.mutate("unblock")}>
            Unblock
          </button>
        )}
        {rights.cancel &&
          (confirm ? (
            <>
              <button
                className={btn}
                disabled={m.isPending}
                onClick={() => m.mutate("cancel-subtree")}
              >
                Confirm cancellation
              </button>
              <button onClick={() => setConfirm(false)}>Keep tasks</button>
            </>
          ) : (
            <button className={btn} onClick={() => setConfirm(true)}>
              Cancel subtree
            </button>
          ))}
      </div>
      {m.isError && <p role="alert">{m.error.message}</p>}
    </section>
  );
}
export function CooldownPanel({ org, employee }: { org: string; employee: EmployeeDetail }) {
  const rights = useRights(org),
    client = useQueryClient();
  const m = useMutation({
    mutationFn: () => resetBreaker(org, employee.id),
    onSuccess: () => client.invalidateQueries({ queryKey: ["employee-detail", org, employee.id] }),
  });
  if (!employee.cooldown_until || Date.parse(employee.cooldown_until) <= Date.now()) return null;
  return (
    <section className={panel} aria-label="Agent cooldown">
      <strong>Cooldown</strong>
      <p>Claims paused until {new Date(employee.cooldown_until).toLocaleTimeString()}.</p>
      {rights.reset && (
        <button className={btn} disabled={m.isPending} onClick={() => m.mutate()}>
          Reset breaker
        </button>
      )}
      {m.isError && <p role="alert">{m.error.message}</p>}
    </section>
  );
}
