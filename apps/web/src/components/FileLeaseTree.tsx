import * as Tooltip from "@radix-ui/react-tooltip";
import { FileCode2, Folder, FolderLock, Lock } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { LeaseItem } from "../api";
import { buildLeaseTree, formatLeaseRemaining, type LeaseTreeNode } from "../lib/lease-tree";
import { formatAbsoluteTime } from "../lib/time";

interface FileLeaseTreeProps {
  leases: readonly LeaseItem[];
  loading?: boolean;
  onSelectTask?: (taskId: string) => void;
}

export function FileLeaseTree({ leases, loading = false, onSelectTask }: FileLeaseTreeProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const roots = useMemo(() => buildLeaseTree(leases), [leases]);

  if (loading) {
    return (
      <div className="space-y-2.5 p-1" aria-label="Loading file leases">
        <div className="skeleton h-4 w-36" />
        <div className="skeleton h-7 w-full" />
        <div className="skeleton h-7 w-5/6" />
        <div className="skeleton h-7 w-full" />
      </div>
    );
  }

  if (roots.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-[var(--border-default)] px-3.5 py-6 text-center">
        <Lock className="mx-auto mb-2 h-5 w-5 text-[var(--text-subtle)]" />
        <div className="text-[12.5px] font-medium text-[var(--text-secondary)]">
          No active file leases
        </div>
        <p className="mt-1 mb-0 text-[11.5px] text-[var(--text-muted)]">
          Agents acquire file leases automatically before editing repository paths.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4 font-mono text-[12px]" data-testid="file-lease-tree">
      {roots.map((root) => (
        <div key={root.id} className="space-y-0.5">
          <LeaseNodeRow node={root} depth={0} nowMs={nowMs} onSelectTask={onSelectTask} />
        </div>
      ))}
    </div>
  );
}

function LeaseNodeRow({
  node,
  depth,
  nowMs,
  onSelectTask,
}: {
  node: LeaseTreeNode;
  depth: number;
  nowMs: number;
  onSelectTask?: (taskId: string) => void;
}) {
  const holder = node.holder;
  const countdown = holder ? formatLeaseRemaining(holder.expiresAt, nowMs) : null;
  const isDir = node.isRepoRoot || node.children.length > 0 || !node.name.includes(".");

  const rowInner = (
    <div
      style={
        holder
          ? {
              backgroundColor: holder.color.solidVar,
              color: "#ffffff",
              paddingLeft: `${depth * 14 + 8}px`,
            }
          : { paddingLeft: `${depth * 14 + 8}px` }
      }
      className={`group flex items-center justify-between gap-2 rounded-md py-1.5 pr-2.5 transition-colors ${
        holder
          ? "my-0.5 font-medium"
          : node.isRepoRoot
            ? "font-semibold text-[var(--text-primary)]"
            : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
      }`}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {depth > 0 && (
          <span
            aria-hidden="true"
            className={`select-none text-[11px] ${holder ? "text-white/75" : "text-[var(--border-strong)]"}`}
          >
            └─
          </span>
        )}
        {holder ? (
          <FolderLock className="h-3.5 w-3.5 shrink-0 text-white" />
        ) : isDir ? (
          <Folder className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
        ) : (
          <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--text-subtle)]" />
        )}
        <span className="truncate">{node.name}</span>
      </div>
      {holder && countdown && (
        <span className="shrink-0 whitespace-nowrap text-[11px] font-medium text-white/95">
          {holder.employeeName} · {countdown.label}
        </span>
      )}
    </div>
  );

  return (
    <div>
      {holder ? (
        <Tooltip.Root>
          <Tooltip.Trigger asChild>
            <button
              type="button"
              onClick={() => onSelectTask?.(holder.taskId)}
              className="block w-full text-left"
              aria-label={`${node.fullPath} leased by ${holder.employeeName}, ${countdown?.label ?? ""}`}
            >
              {rowInner}
            </button>
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Content
              side="left"
              sideOffset={6}
              style={{ boxShadow: "var(--shadow-dropdown)" }}
              className="z-50 max-w-xs rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-3 py-2 font-sans text-[12px] text-[var(--text-primary)]"
            >
              <div className="font-semibold">{holder.employeeName}</div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                Pattern: {holder.pathPattern}
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                Task: {holder.taskId.slice(0, 12)}
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                Expires: {formatAbsoluteTime(holder.expiresAt)}
              </div>
              <Tooltip.Arrow className="fill-[var(--border-default)]" />
            </Tooltip.Content>
          </Tooltip.Portal>
        </Tooltip.Root>
      ) : (
        rowInner
      )}

      {node.children.length > 0 && (
        <div className="relative">
          {node.children.map((child) => (
            <LeaseNodeRow
              key={child.id}
              node={child}
              depth={depth + 1}
              nowMs={nowMs}
              onSelectTask={onSelectTask}
            />
          ))}
        </div>
      )}
    </div>
  );
}
